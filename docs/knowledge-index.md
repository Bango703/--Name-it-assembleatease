# Knowledge index

Start every task here (`docs/process/deep-execution-protocol.md`, section 4). Read only what the task touches; inspect code when a document may be stale.

## Instructions
- `CLAUDE.md`: the constitution. Board, panel, 17 Articles, critical modules, enforcement. Governs.
- `AGENTS.md`: external-copy boundary, working rules, auditor brief.
- `docs/process/deep-execution-protocol.md`: how every change is executed, verified and recorded.

## State of the system
- `docs/current-state.md`: verified recent capabilities and limitations.
- `docs/work-in-progress.md`: active work, blockers, next action.
- `business-artifacts/backlog.md`: the single prioritized backlog.

## Business rules
- `docs/business-rules/dispatch-contract-v1.md`: geography, eligibility and dispatch target contract (proposed, owner, 2026-11-13).
- `docs/business-rules/pricing-model-v1.md`: pricing foundation: lowest final price among trusted options, catalog rules, stepped fee on custom quotes, how Easers price, what agents may adjust (proposed, 2026-11-13; numbers await owner approval).
- `docs/platform/00-PLATFORM-CONSTITUTION.md`, `docs/platform/10-SOURCE-OF-TRUTH.md`: who owns each fact.

## Decisions
- `docs/decisions/2026-11-13-dispatch-contract-audit.md`: current system measured against the dispatch contract; Phase 1 to 3 plan; open owner decisions.
- `docs/decisions/2026-11-21-persona-identity.md`: Persona as a second Easer ID provider (built, off); owner dashboard steps and the legal wording to approve before go-live.
- `docs/decisions/2026-11-21-ios-release-audit.md`: what Easer 1.1 and Customer 1.0.1 must include, App Store Connect checks, screenshot plan.
- iOS Spanish: `mobile/ios/Localization/es.json` is the only place to edit Spanish; `node scripts/build-ios-strings.mjs` rebuilds both apps' `Localizable.xcstrings` and `InfoPlist.xcstrings` (never edit those); `scripts/lib/ios-strings.mjs` decides what is translated (SwiftUI text parameters and `String(localized:)`) and the placeholder for each interpolation; guard `scripts/test-ios-spanish.mjs`. App Store frames (v3, 2026-12-03): `scripts/app-store-frames.py` lays out each frame from `mobile/ios/Customer/UITests/store-captions.json` or `mobile/ios/App/UITests/store-captions.json` (photo above a curve, tilted phone, pieces of the screen lifted out, pills; frames 1-2 can share one photo as a panorama) and writes 6.9-inch `<lang>/` plus 6.3-inch `<lang>-6.3/` files; shared spec rules in `scripts/lib/app-store-frames-spec.mjs`. Easer screenshots build from `mobile/ios/App/screenshots.yml` with `SCREENSHOT_FIXTURES`: `mobile/ios/App/Screenshots/screenshot-fixtures.json` answers every request with sample jobs at catalog prices (no account; the shipping `App.xcodeproj` never compiles it; guard `scripts/test-easer-native-app.mjs` checks prices, pay share, payout words and referral terms against the server).
- `docs/decisions/2026-11-13-custom-quote-take-rate-research.md`: competitor fees, take rates, cost per job, price sensitivity, Austin prices; evidence for the pricing model.
- `docs/decisions/2026-11-17-ai-assistant-channel.md`: the AI assistant connector at /api/mcp (Claude, ChatGPT): six read-only tools, the directory rules they follow, cart links to /book, the AI assistant channel, evidence and activation.

## Incidents
- `docs/incidents/2026-11-13-live-e2e-dispatch-and-quote-defects.md`: five defects found by the live hybrid test (#449 to #453), causes and prevention.
- `docs/incidents/2026-11-15-owner-console-live-review.md`: five problems the owner found in the live console (Messages off-screen, waitlisted onboarding refused, .webp on Google, squeezed items, cramped Market Demand).
- `docs/incidents/2026-11-16-today-schedule-order.md`: Today and the Live Ops Today panel listed 11:00 AM above 8:00 AM; clock order on the server and the screen.
- `docs/incidents/2026-11-17-review-email-look.md`: the review request was a bare page outside the shared email frame with the ask buried; research on how review requests look; stars that open /review with the rating chosen.
- `docs/incidents/2026-12-03-klarna-checkout-silence.md`: an unfinished Klarna checkout sent the customer nothing and its payment link took only cards; the 15-minute follow-up, Klarna or card on the link, and two latent defects found on the way.
- `docs/incidents/2026-11-13-easer-price-request-page.md`: the Easer price-request page did not say where a request stood; server stages and the rebuilt page.

## Architecture (docs/platform)
By area. Each file states its own "As of" date; check code when it is old.
- Domain and data: `01-SYSTEM-CONTEXT.md`, `04-DOMAIN-MAP.md`, `05-DATA-MODEL.md`, `06-STATE-MACHINES.yaml`, `20-BOOKING-LIFECYCLE.md`.
- Dispatch: `19-DISPATCH-ARCHITECTURE.md`, `19-DISPATCH-REVIEW.md`, `14-DUPLICATE-PATH-REGISTER.md`.
- Money: `16-PAYMENT-ARCHITECTURE.md`, `17-FINANCIAL-LEDGER.md`, `18-EASER-PAYOUTS.md`, `05-FINANCIAL-CONTRACT-STATUS.md`.
- Events and notifications: `06-EVENT-OUTBOX-BOUNDARY.md`, `07-EVENT-CATALOG.yaml`, `12-NOTIFICATION-MATRIX.yaml`, `25-NOTIFICATION-POLICY.md`.
- Security and audit: `11-PERMISSION-MATRIX.yaml`, `26-SECURITY-MODEL.md`, `27-AUDIT-MODEL.md`.
- Operations: `14-FAILURE-MATRIX.md`, `23-WORKER-CATALOG.yaml`, `24-SCHEDULER-CATALOG.yaml`, `28-OBSERVABILITY.md`, `29-DISASTER-RECOVERY.md`.
- Testing and release: `34-TEST-STRATEGY.md`, `35-E2E-SCENARIO-CATALOG.md`, `36-RELEASE-CHECKLIST.md`.
- Product surfaces: `30-OWNER-IA.md`, `31-CUSTOMER-IA.md`, `32-EASER-IA.md`, `33-DESIGN-SYSTEM.md`.

## Code anchors (verify before relying on them)
- Geography today: `api/_source-of-truth.js` (`isTexasZip`, `AUTOMATIC_DISPATCH_*`, `SERVICE_MARKETS` covering every Texas ZIP, `zipLocation`, `serviceAreaCheck`, `TRAVEL_RADIUS_MILES`), `api/_texas-zip-locations.js` (generated by `scripts/build-texas-zip-locations.mjs` from the Census Gazetteer), `api/_booking-location.js`, `api/_easer-coverage.js`, `api/_market-area.js` (`describeEaserServiceArea`, labels), `api/booking/_dispatch-internal.js` (`bookingLocation`, `findEligibleEasers`). Guard: `scripts/test-service-areas.mjs`.
- Custom quotes and Easer prices: `api/booking/_quote-state.js`, `api/booking/_quote-offers.js`, `api/booking/_quote-offer-invites.js`, `api/owner/quote-approve.js`.
- Declining a request: `api/booking/_decline-reasons.js` (`OWNER_DECLINE_REASONS`: six reasons the owner taps, the saved text, and which customer email each sends; duplicate or test sends none), `api/booking/decline.js`; the owner dashboard `#decline-reason` list mirrors it. A customer declining their own quote uses `QUOTE_DECLINE_REASONS` in `api/owner/quote-approve.js`. Guard: `scripts/test-owner-decline-reasons.mjs`.
- AI suggestions for messages, texts and cases: `api/_ai-assist.js` (what a suggestion says, what may ever send on its own), `api/_ai-assist-runner.js` (what waits for a reply, outcomes, automatic send through `POST /api/booking/message`), `api/owner/ai-assist.js`, `api/cron/ai-assist.js`, migration 135, `owner/assets/ai-assist.js` (dashboard card; never sends). Closing easy cases without the owner: `caseCloseCandidate` (records prove a reason: test booking, duplicate, finished booking, answered 2 days ago, spam) and `reviewCaseForClosing` (the AI must be certain) in `api/_ai-assist.js`; `reviewCasesForClosing` closes through `transitionOperationCase` as "AI assistant"; never damage, quality, payment, dispute, safety, no-show, high or critical. Flags `AI_ASSIST_ENABLED`, `AI_AUTO_REPLY_ENABLED` (off), `AI_CASE_AUTOCLOSE_ENABLED` (on). Guard: `scripts/test-ai-assist.mjs`.
- Partner accounts: `api/_partners.js`, `api/owner/partners.js`, `api/_promotions.js`.
- AI assistant connector: `api/mcp.js` (transport), `api/_mcp-tools.js` (tools), `api/_public-facts.js` (booking facts shared with llms.txt); the cart link is read by `book.html` (`params.getAll('add')`); guards `test-mcp-server`, `test-mcp-sdk-client`, `tests/e2e/ai-assistant-cart.spec.mjs`.
- Owner console frame: `owner/assets/console-frame.js` (number cards, tabs with counts; every screen builds them here), styles in `owner/assets/console.css` ("every screen"); each card is the length of the list it opens (`tests/e2e/owner-console-screens.spec.mjs`).
- Market Demand map: `owner/assets/market-demand-map.js` (draws the server snapshot: area bubbles, Easers at their ZIP, ready Easers' travel distance, an area's requests; decides nothing), Leaflet 1.9.4 self-hosted in `owner/assets/vendor/leaflet/` (BSD-2-Clause, OpenStreetMap tiles with attribution); positions and travel distance come from `api/owner/market-demand.js` (`mapPoint` and `marketPoint` over `zipLocation`, `easerTravelRadiusMiles` through `loadTravelRadii`, the loader dispatch uses). The acquisition report and the analytics browser setting are on Marketing. Guards: `tests/e2e/owner-market-demand-console.spec.mjs`, `scripts/test-market-demand-refresh.mjs`, the Market Demand section of `scripts/test-owner-dashboard-polish.mjs`.
- Where a booking stands: `api/booking/_booking-stage.js` (`bookingStage`, `BOOKING_STAGE_INFO`: one stage, the owner's words for it, and whose move it is). `BOOKING_STAGE_FIELDS` is every column it reads; a query that stages rows selects them. Read by Live Ops (`api/owner/_active-jobs.js` for the active list and labels, and every category in `api/owner/live-ops.js`), dispatch health (`api/owner/_dispatch-health.js`), the daily summary (`notConfirmedByStage`), the stranded-booking email (`api/_stranded-bookings-core.js`), Market Demand (`bookingOutcome`, `demandRowTag`, `groupDemandOutcomes`), the customer list (`customerCheckoutUnfinished`), the checkout follow-up and ops-alert's same-day rule; guard `test-booking-stage` (includes Live Ops select parity).
- Unfinished checkouts: `api/booking/_pending-payment-recovery.js` (`isUnfinishedCheckout`, shared with Market Demand), `api/cron/checkout-followup.js` (one email after 15 minutes), `api/owner/send-payment-continuation.js` (`sendPaymentContinuation`, the one sender for the owner's button and the cron; `continuationKind` picks the wording), `api/booking/payment-recovery.js` (the secure page: card, or Klarna with `Pay by card instead`), `api/_notification-retry-eligibility.js` (`payment_continuation`: resend only while the link is current); guard `test-checkout-followup`.
- Why a booking was lost: `api/booking/_loss-cause.js` (`bookingLossCause` reads the booking timeline: Easer no-show, Easer dropped it, Easer never accepted, no Easer available, card payment failed, quote not approved, customer cancelled, or the owner's reason; the owner's own Easer account and an assignment still waiting are never blamed; `loadEaserLostJobs` lists the lost jobs an Easer is named in). Read by Market Demand (`loss` on each lost booking) and the Easer reliability panel (`lostJobs` from GET /api/owner/easer-reliability). Guard: `scripts/test-booking-loss-cause.mjs`.
- AI research before replying or closing: `api/_ai-research.js` (read-only tools: find_person by phone, email or name; get_booking; get_easer; get_case; get_texts) and `api/_ai-agent.js` (`researchAndDecide` loop, `researchMessage`, `researchCase`, and `verifyCaseClose`, which confirms a close from what the AI opened: that person's finished booking, or a lead 21+ days old that never booked). What may send stays in `routineDecision` (`api/_ai-assist.js`); automatic replies are on unless AI_AUTO_REPLY_ENABLED=false. Guards: `scripts/test-ai-research-agent.mjs`, `scripts/test-ai-assist.mjs`.

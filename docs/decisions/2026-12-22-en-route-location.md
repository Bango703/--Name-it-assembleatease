# Optional Easer location on the way, from On the way until Arrived

Date: 2026-12-22. The owner approved the build that day ("okay"). Built 2026-12-22 to 2026-12-23 on branch `feat/en-route-location` (worktree `aae-en-route`), on top of the merged arrival-visibility work (PR #576). Local commits: 4dc262fc (server), 218b8d6c (Live Ops, customer estimate, web and Android client, privacy text), 794c5430 (iPhone apps), 393628a3 (Android plugin), and the docs commit that adds this record. Nothing is pushed or deployed. It is off: `EN_ROUTE_SHARING_ENABLED` is not set, so nothing is collected and every screen shows what it showed before.

Backlog: EASER-EN-ROUTE-LOCATION (in progress), plus EASER-EN-ROUTE-IOS, EN-ROUTE-ANDROID-FGS, APP-REVIEW-EN-ROUTE-NOTES, EN-ROUTE-E2E, LEGAL-VERSION-THUMBTACK-409, EN-ROUTE-ETA-CALIBRATION, START-TRAVEL-NAMING, VAULT-PRE-UNLOCK, CUSTOMER-APP-EN-ROUTE-REFRESH. The blocker is DISPATCH-DECLINE-CLASSIFICATION. The App Review and Play texts are in `docs/app-review/2026-12-22-en-route-location.md`.

## What
- An Easer may choose to share their phone's location from the moment they say they are on the way until they check in. The button is "On My Way" on the web and Android, and "Start travel" in the iPhone app. Sharing is optional. The Easer is asked once, after On the way has saved, and the question never holds up On the way. "Don't share" is recorded and not asked again automatically. A switch in the iPhone app's Account screen and on the web profile changes it.
- We keep only the latest point: one row per booking in `booking_en_route_location`, with `booking_id` as the primary key, so there is nowhere to keep a route. The share ends at Arrived, at a cancel, at a reassign, when the job leaves on the way for any other reason, at Stop sharing, when the Easer turns sharing off, when the switch is off, or 2 hours after On the way, whichever comes first. An ended row holds no coordinates and no token: a CHECK in migration 148 makes the database refuse anything else.
- Owner: Live Ops gets an "On the way" panel. It has a map with one pin per sharing Easer ("Last seen 1 min ago", "Approximate location (±450 m)" when the fix is poor, and the estimate). Every other job on the way is listed as "Location not shared", one neutral label whatever the reason. Each Active jobs row at the on-the-way stage gets one line. The server decides which list each job is in, and the count is the length of those lists.
- Customer: one sentence on /track and in the booking list: "Almost there.", "About N minutes away." or "More than an hour away.". The customer iPhone app shows the same sentence from its next build. The sentence is absent when the point is older than 5 minutes, less precise than 1,000 m, or missing. A customer never sees a map, coordinates, "ETA", "GPS", "tracking" or a reason why there is no estimate.
- Dispatch, tiers, reliability, ratings, pay and AI never read it. `scripts/test-en-route-location.mjs` names the files that may.

## Why
"Where is my pro?" is the most anxious moment of a booking for a customer, and today the owner cannot answer it. The arrival-visibility work (ARRIVAL-VISIBILITY) shows whether the Easer was at the address. This covers the drive there. The scope (optional, only on the way, latest point only, never used for ranking) is what the legal basis below depends on.

## Legal basis (checked 2026-12-23 against the primary sources)
1. **Federal worker classification.** The DOL final rule "Employee or Independent Contractor Status Under the Fair Labor Standards Act, Family and Medical Leave Act, and Migrant and Seasonal Agricultural Worker Protection Act" is at 91 FR 75646-75742. It was published 2026-11-23, takes effect 2027-01-22, and amends 29 CFR parts 500, 795 and 825 ([Federal Register document 2026-23777](https://www.federalregister.gov/documents/2026/11/23/2026-23777/employee-or-independent-contractor-status-under-the-fair-labor-standards-act-family-and-medical)).
   - Example 29 CFR 795.115(b)(3) (pp. 75739-75740) describes a delivery app that "remotely monitors the individual's locations while the application is engaged", where the individual can "accept or decline deliveries without penalty" and work for competitors. Its application says the location monitoring is "not indicative of an employment relationship under these facts", and that "Using technology to facilitate business operations does not indicate control over the individual".
   - Example 795.115(b)(2) (p. 75739) describes an app that demotes a worker "in a tiered rewards program tied to each worker's recorded acceptance rate". Its application says that is "exercising substantial control ... indicating employee status".
   - So location sharing is defensible only next to declining without penalty. Today `api/booking/_dispatch-internal.js` adds up to 50 points for acceptance rate (lines 273-276) and takes 200 points off for a decline in the last 2 hours (lines 282-286). `api/cron/tier-check.js` requires 80% acceptance for professional and 85% for elite (lines 53-54), and flags an Easer under 50% as a chronic decliner (line 60). That is the (b)(2) pattern, which is why DISPATCH-DECLINE-CLASSIFICATION blocks turning this on.
   - The rule covers the FLSA, FMLA and MSPA only. It does not decide IRS or Texas status, and it may be challenged in court ([DOL release](https://www.dol.gov/index.php/newsroom/releases/whd/whd20261119); [Foley summary](https://www.foley.com/insights/publications/2026/11/department-of-labor-finalizes-its-independent-contractor-regulation-applicable-to-determining-employee-status-under-key-federal-laws/)).
2. **Texas unemployment (TWC).** Under 40 TAC 815.134(b)(2) ([text](https://www.law.cornell.edu/regulations/texas/40-Tex-Admin-Code-SS-815-134)), a marketplace contractor is not employed by the platform when nine conditions hold, in the contract and in practice. None of them mentions monitoring or location. Condition (E) requires the contractor to be "free from control by the marketplace platform as to where and when the marketplace contractor works". That is a risk, not a basis: location must never be used to direct where or when an Easer works. Hence the design: sharing starts only after the Easer says they are on the way, it is optional, nothing about offers, ratings or pay reads it, and the Easer copy never says "required".
3. **Texas privacy (TDPSA, Tex. Bus. & Com. Code ch. 541).**
   - Precise geolocation (541.001(21): within a radius of 1,750 feet) is sensitive data (541.001(29)(D)).
   - The chapter does not reach an Easer acting as our contractor. "Consumer" excludes "an individual acting in a commercial or employment context" (541.001(7)). Section 541.003(15) exempts "data processed or maintained in the course of an individual ... acting as an agent or independent contractor of a controller ... to the extent that the data is collected and used within the context of that role" ([statute text](https://tcss.legis.texas.gov/resources/BC/pdf/BC.541.pdf)).
   - We treat it as sensitive anyway: opt-in, versioned consent, disclosed in `privacy.html`, latest point only, and deleted when sharing stops. The customer sees only a sentence.
4. **Apple App Review** ([guidelines](https://developer.apple.com/app-store/review/guidelines/)).
   - 5.1.5: use location "only when it is directly relevant to the features and services provided by the app", and "notify and obtain consent before collecting, transmitting, or using location data".
   - 5.1.2(i): an app "may not require users to enable system functionalities (such as push notifications, location services, tracking) in order to access functionality ... or receive monetary or other compensation".
   - 2.5.4: background services only "for their intended purposes".
   - Hence: When In Use only, never Always. The background session starts in the foreground at the tap. The purpose string says what the location is for (`mobile/ios/App/App/Info.plist` and `InfoPlist.xcstrings`, en and es). Every job step works without location.
5. **Google Play.**
   - On Android 14 and later, a location foreground service needs a Play Console declaration: what it does, what happens if it is deferred, and "a link to a video demonstrating each foreground service feature". For user-initiated location sharing, the video must "Show the user triggering the location-sharing feature" ([Play help 13392821](https://support.google.com/googleplay/android-developer/answer/13392821)).
   - The location permissions policy asks for a prominent in-app disclosure before the system prompt ([Play help 9799150](https://support.google.com/googleplay/android-developer/answer/9799150)). Our sheet's Android line is that disclosure. Play's required wording overrides the no-why copy rule, as contracts do.
   - Tracked in EN-ROUTE-ANDROID-FGS.

## Decisions made in the build
- **One trip token per share.** Only its sha256 is stored (`token_hash`). The Easer's sign-in only starts a share and sets consent.
  - The Android foreground service runs for up to 2 hours without the page, and cannot renew a sign-in that lasts about an hour.
  - An iPhone background post must never trigger the app's sign-out path.
  - Clearing the row revokes the token at once.
  - Starting from a second device rotates the token, so the first device stops at its next post. That is accepted.
- **Posting numbers live once on the server.** `EN_ROUTE_CLIENT_RULES` in `api/_en-route-location.js`:
  - at most one point every 30 s, unless the phone moved 120 m;
  - a heartbeat every 120 s, and the route time refreshed every 120 s;
  - 1,000 m accuracy at most;
  - 120 minutes in total, stale after 300 s.
  The start reply and the GET send them. No client keeps numbers of its own, and a client that receives none does not start.
- **A point is `{ lat, lng, accuracy, fixAgeSeconds, etaSeconds?, client }`.** A relative age ignores a wrong phone clock. Speed and heading are not collected.
- **The customer estimate has its own field, `arrival_estimate_text`, not `customer_status_detail`.** Installed customer apps do not refresh on their own, so a countdown in the status detail would freeze into a false statement (Article 16).
- **Ending works in three layers.**
  - Every read applies the verdict (`enRouteLocationVerdict`), so a row that should have ended counts for nothing.
  - Each writer that moves a job off on the way calls the fail-open `endEnRouteLocation` after its own update succeeds, as a separate statement. That covers Arrived in `api/booking/easer-status.js`, cancels in `api/booking/cancel.js`, `api/booking/customer-cancel.js` and `api/booking/guest-cancel.js`, and an active reassign in `api/booking/assign.js`. It is never part of the same write, so a missing migration 148 cannot break Arrived or a cancel.
  - The 15-minute `api/cron/easer-arrival-nudge.js` sweeps the rest. It is not expire-offers, because dispatch code may not touch this data.
- **A stop is final for its token.** Only a signed-in start from a tap reopens sharing on the same trip, and a late point can never revive a share.
- **Consent is versioned** (`EN_ROUTE_CONSENT_VERSION`). A choice made under an older version reads as undecided, so a material change to the disclosure asks again.
- **The server writes the owner's words, and they are neutral.** "Location not shared" covers declined, off and no signal alike. The timeline never says that the Easer turned sharing off: "Location sharing ended." is the whole line for a stop, a withdrawal or the switch.
- **The privacy notice does not promise the 90-day arrival purge**, because nothing runs it (ARRIVAL-COORD-PURGE).
- **The distance-only estimate is uncalibrated** (EN-ROUTE-ETA-CALIBRATION). It is 1.3 times the straight line at 11.2 m/s, rounded up to 5 minutes, and never under 5. A route time from the phone is floored at the straight line at 35 m/s, so a tampered "1 minute away" cannot stand.
- **Not added:** ARRIVAL-CONSENT-READ, which the server design reported (easer-status re-stamped the check-in consent on every check-in). It is already fixed by the merged arrival-visibility work: `api/booking/easer-status.js` reads `LOCATION_CONSENT_FIELDS` from the profile row and stamps only a first consent.

## What is built
- **Schema.** `api/migrations/148_en_route_location_sharing.sql`, not applied. It holds the table and its CHECKs, the two RPCs (`start_en_route_share` and `record_en_route_location`, which lock the booking first and run for the service role only), and four consent columns on `profiles`. The rollback SQL is at the end of the file.
- **Rules.** `api/_en-route-location.js`, the one owner. The customer's sentence is `arrivalEstimateText` in `api/booking/_customer-status.js`.
- **Endpoints.**
  - `api/booking/en-route-location.js`: start, point and stop.
  - `api/assembler/en-route-sharing.js`: the Easer's choice.
  - Rate limits `en_route_start` and `en_route_location` in `api/_ratelimit.js`.
- **Readers.**
  - `api/owner/live-ops.js` and `api/owner/_active-jobs.js` for the `enRouteMap` and the `_en_route` line.
  - `api/booking/track.js` and `api/booking/customer-bookings.js` for `arrival_estimate_text`.
  - `api/_customer-push.js` for the lock-screen estimate behind `EN_ROUTE_ETA_TRACKER_ENABLED`.
- **Owner screen.** The panel in `owner/index.html`, `owner/assets/en-route-map.js` (vendored Leaflet, OpenStreetMap tiles) and styles in `owner/assets/console.css`.
- **Easer, web and Android shell.** `assets/js/en-route-share.js` holds the client and all of its words. It is wired into `assembler/my-assignments.html`, `assembler/index.html` and `assembler/profile.html`. The page watches the position only on the Jobs page while it is visible, because `vercel.json` allows geolocation on `/assembler/my-assignments` only. In the Android app it starts the EnRouteShare plugin at the pinned https URL (`mobile/android/app/src/main/java/com/assembleatease/easer/`).
- **iPhone.** In the Easer app: `mobile/ios/App/App/EaserEnRoute.swift`, with edits to EaserStore, EaserViews, EaserModels and AppDelegate, plus Info.plist and the string catalogs. In the customer app: CustomerModels, CustomerViews and the Live Activity.
- **Words and legal.** `privacy.html` (on-the-way sharing, the check-in reading, sensitive data, the Maps and routing processors, what the customer sees, retention), `terms.html` (date only), `api/_legal-consent.js` (both versions `2026-12-23-en-route-location-v1`), `api/chat.js`, `AGENTS.md` (the copy rule), `api/_customer-language.js` (forbidden terms) and `business-artifacts/easer-app-store-submission.md`.

## Switches
- **`EN_ROUTE_SHARING_ENABLED`** is on only when it is exactly `true`. While it is off:
  - start answers `sharing:false` with reason `off`;
  - a phone's point ends its share (`sharing_disabled`) and gets 410;
  - the sweep ends every open share within 15 minutes;
  - Live Ops, /track and the booking list show nothing new;
  - the consent GET says `available:false` and its POST answers 409.
- **`EN_ROUTE_ETA_TRACKER_ENABLED`** controls the customer lock-screen estimate. It works only with the first switch also on. Leave it off until the customer app build that shows it is live.

## If migration 148 is not applied
The switch is off by default, so nothing runs. With the switch on but 148 missing:
- On the way is unchanged.
- Start answers `unavailable` and every client hides the feature.
- `endEnRouteLocation` is a no-op after Arrived, a cancel or a reassign.
- Live Ops shows "Location sharing needs migration 148.".
- /track and the booking list send no estimate.
- The consent GET says unavailable.
- The sweep does nothing.

A schema-cache lag right after applying it (PGRST204 or PGRST202) reads the same way. Easer sign-in, the profile and readiness are untouched, because `EASER_ACCESS_PROFILE_PROJECTION` in `api/_easer-access.js` and the iPhone app's profile select do not change.

## Enable checklist (in this order; each step is the owner's call)
1. **General Counsel decides DISPATCH-DECLINE-CLASSIFICATION**: keep, soften (no penalty for a decline) or remove the acceptance bonus, the decline penalty and the tier acceptance thresholds. The DOL example that makes location sharing neutral, 795.115(b)(3), assumes an Easer can decline without penalty. A change to `api/booking/_dispatch-internal.js` (a critical module) needs the owner's explicit approval. The contractor agreement and the tier program text follow the decision.
2. **Push, merge and deploy with the switch off.** The legal version bump refuses a Thumbtack payment that spans the deploy (LEGAL-VERSION-THUMBTACK-409). Fix that first, or deploy when no Thumbtack payment link is open. If the deploy happens after December 22, 2026, move the privacy and terms dates and both version strings in `api/_legal-consent.js` to the deploy date in the same change (`scripts/test-legal-consent-and-privacy.mjs` enforces the match).
3. **The privacy text is live.** The live /privacy page shows the new date and "never a route or location history", and no longer says "never continuously".
4. **Apply migration 148.** The owner runs it in the SQL editor, with the SQL given inline. Then check that `platform_schema_state` lists 148 and that Live Ops still loads.
5. **Turn on `EN_ROUTE_SHARING_ENABLED=true`** in Vercel and redeploy. Do it when no real job is about to go on the way, and run step 6 straight after.
6. **One real drive on each platform, with a booking marked as a test.**
   - iPhone: an Easer app build (TestFlight) with Maps in front, for 20 minutes or more.
   - Android: the app build (internal track) with the screen off, for 20 minutes or more. Use a Samsung and a Pixel when both are at hand.
   - The web Jobs page on a phone.
   - Pass means each of these holds:
     - the sheet appears once, after On the way has saved;
     - the Live Ops pin moves and "Last seen" stays under 5 minutes while driving;
     - /track shows the sentence and drops it when the phone goes quiet;
     - Arrived, Stop sharing and a cancel each end the share: the Live Ops line goes, and the row has no point and no token.
   - Any failure means the switch goes back off and the cause is fixed first.
7. **Store releases.** They follow APP-REVIEW-EN-ROUTE-NOTES (iPhone) and EN-ROUTE-ANDROID-FGS (Play). Both need the switch on during review, or the reviewer never sees the prompt.

## Rollback
- **Preferred:** unset `EN_ROUTE_SHARING_ENABLED`, or set it to `false`. A phone's next point gets 410, and the sweep ends every open share within 15 minutes.
- **Full:** run the commented ROLLBACK block at the end of migration 148, which drops the RPCs, the table and the consent columns. The web code reads a missing table as "not shared".

## Still unverified
- The Swift and Java do not compile here. Only Codemagic builds them.
- Nothing has run on a real device yet:
  - iPhone background updates with Maps in front, the location indicator, and relaunch after iOS ends the app;
  - Android manufacturer battery limits with the screen off;
  - whether the Android WebView enforces Permissions-Policy.
- Postgres lock behaviour under real concurrency (reasoned, not run).
- Whether App Store Connect raises ITMS-90683 for the Always key once `UIBackgroundModes` includes location. If it does, add `NSLocationAlwaysAndWhenInUseUsageDescription` with the same text, and never request Always.
- That `activity_logs` and `operational_events` accept the new event types. No CHECK was found, and `scripts/check-status-constraint-drift.mjs` passes.
- The planned browser test `tests/e2e/easer-en-route-share.spec.mjs` was not written (EN-ROUTE-E2E).
- The DOL rule does not settle IRS or Texas status. General Counsel owns that call.

## Guards
- `scripts/test-en-route-location.mjs` (end of `test:launch:recent`):
  - the rules, the start, point and stop endpoints, and the consent endpoint;
  - no coordinate in any reply, and migration 148 against the JS lists;
  - every writer's end hook and the sweep;
  - the isolation from dispatch, tiers, reliability, readiness and AI;
  - no coordinate in logs, the customer replies, and the lock-screen estimate.
- `scripts/test-en-route-share-client.mjs` (end of `test:launch:recent`): the web and Android client in a vm. It covers inert when unavailable, the post rule, visibility, a 410 ends it, no storage of a position or the token, the hooks in my-assignments, and the header.
- Extensions to existing tests:
  - `scripts/test-live-ops-active-jobs.mjs`: pins plus jobs without a location equals the jobs on the way;
  - `scripts/test-arrival-verification.mjs`: no trail in 148, Arrived ends the share;
  - `scripts/test-customer-language.mjs`: GPS, coordinates, ETA and tracking are forbidden customer words;
  - `scripts/test-legal-consent-and-privacy.mjs`: the privacy text;
  - `scripts/test-easer-native-app.mjs` section 8s, `scripts/test-customer-native-app.mjs` section 4e, and `scripts/test-native-app.mjs` section 5 (Android).
- Picked up without changes: `scripts/check-status-constraint-drift.mjs` reads the new CHECKs, and `scripts/test-booking-retry-limits.mjs` reads the two new rate limits.

# App Review and Google Play texts: location on the way (Easer app)

Internal reference for the owner when submitting a native build that adds on-the-way location sharing. This is not a customer or Easer page, so nothing here is linked from the site. Decision and legal basis: `docs/decisions/2026-12-22-en-route-location.md`. Backlog: APP-REVIEW-EN-ROUTE-NOTES (iPhone), EN-ROUTE-ANDROID-FGS (Play).

## Before either submission
- Migration 148 is applied and `EN_ROUTE_SHARING_ENABLED=true` is live (steps 4 and 5 of the enable checklist in the decision record). With the switch off, the consent prompt never appears and the reviewer cannot see the feature.
- The App Review Easer account (APP-REVIEW-DEMO-EASER) has an accepted booking marked as a test.
  - Its appointment must be at or before the time you submit. Start travel opens 120 minutes before the appointment, and I've arrived opens 60 minutes before (`api/booking/_appointment-gates.js`). That gate has no upper limit, so a job whose time has already come stays open for both steps whenever the review happens.
  - Not checked: whether any other alert or cron acts on an accepted test job left past its time while the review waits. Look at Live Ops after creating it.
- Write the job's ref into the notes below in place of `[REF]`.

## iPhone: App Store Connect > App Review Information > Notes
Paste this, with the ref filled in:

> Location. The Easer app asks only for When In Use permission and never requests Always. (1) Location on the way, optional: after the Easer taps Start travel on an accepted job and chooses Share location in an in-app prompt (also in Account > Share location on the way), the app shares the latest position until they tap I've arrived, the job is cancelled or reassigned, 2 hours pass, or they tap Stop sharing. It uses the location background mode with a CLBackgroundActivitySession started in the foreground at that tap; iOS shows the location indicator while it runs. At most one position every 30 seconds is sent, only the latest is kept, and it is deleted when sharing stops. AssembleAtEase sees it on a map; the customer sees only an arrival estimate in minutes. (2) Check-in: one reading when the Easer taps I've arrived. Every job step works without location, and job offers, ratings and pay do not depend on it. To test: sign in with the review account, open test job [REF] in Jobs, tap Start travel, choose Share location, then tap I've arrived. A screen recording from an iPhone is attached.

What each sentence rests on in the code, so the notes stay true if the code changes:
- When In Use only, never Always: `scripts/test-easer-native-app.mjs` section 8s fails on `requestAlwaysAuthorization`, `allowsBackgroundLocationUpdates`, significant-change monitoring, `CLMonitor`, `CLVisit` or an `NSLocationAlways` key.
- The session is made in the foreground at the tap: `CLBackgroundActivitySession()` appears only in `arm`, `begin` and `resumeAfterRelaunch` in `mobile/ios/App/App/EaserEnRoute.swift`, and `arm` requires the app to be active.
- The 30 seconds and the 2 hours are `EN_ROUTE_CLIENT_RULES` and `EN_ROUTE_SHARE_MAX_MS` in `api/_en-route-location.js`. The app reads them from the server. If either changes, change these notes.
- Only the latest point is kept, and it is deleted when sharing stops: migration 148 (one row per booking; an ended row holds no point, by CHECK).
- The customer sees minutes only: `arrivalEstimateText` in `api/booking/_customer-status.js`.

## iPhone: screen recording to attach
Record on a real iPhone with the review account and the test job:
1. Open the job and tap Start travel.
2. The prompt "Share your location on the way?" appears. Tap Share location.
3. The system When In Use prompt appears. Allow it.
4. The location indicator appears in the status bar, along with the job's Location row and its Stop sharing button.
5. Tap I've arrived. The row and the indicator go away.

Guideline 2.5.4 limits background location to its stated purpose, and 2.1 requires that the reviewer can reach every feature.

## iPhone: App Privacy answers
These are unchanged and still match. `mobile/ios/App/App/PrivacyInfo.xcprivacy` already declares Precise Location: collected, linked to the user, not used for tracking, purpose App Functionality. Check that App Store Connect > App Privacy says the same.

## iPhone: purpose string (as built)
`NSLocationWhenInUseUsageDescription`, in `mobile/ios/App/App/Info.plist`, with Spanish from `mobile/ios/Localization/es.json` through `node scripts/build-ios-strings.mjs`:
- EN: "If you choose to share your location on the way to a job, we see where you are until you arrive and the customer sees an arrival estimate. Your location is also shared once when you check in, to confirm you arrived. You can travel and check in without it."
- ES: "Si decides compartir tu ubicación en camino a un trabajo, vemos dónde estás hasta que llegues y el cliente ve un tiempo estimado de llegada. Tu ubicación también se comparte una vez cuando registras tu llegada, para confirmar que llegaste. Puedes viajar y registrar tu llegada sin compartirla."

If App Store Connect asks for the Always key on upload (ITMS-90683), add `NSLocationAlwaysAndWhenInUseUsageDescription` with the same text. Never request Always.

## Android: Play Console > App content > Foreground service permissions
- Type: location. Use case: user-initiated location sharing.
- Description (draft, paste as is):

> User-initiated location sharing: after an Easer taps On My Way on an accepted job and chooses to share location, a location foreground service with an ongoing notification sends the device location until they tap Arrived or Stop sharing, the job is cancelled or reassigned, or 2 hours pass. The customer sees an arrival estimate. The service stops when the trip ends.

- Impact if the task is deferred or interrupted: the customer sees no arrival estimate and our team sees no position. On My Way and Arrived work exactly the same.
- Video (required: a link to a video "demonstrating each foreground service feature", which for location sharing must show the user triggering it). Record on a real Android phone, upload it as an unlisted link, and show:
  1. On My Way.
  2. The in-app sheet with its Android disclosure line.
  3. Share location.
  4. The system location prompt.
  5. The "Sharing your location" notification.
  6. Arrived, or Stop sharing, and the notification gone.

## Android: prominent disclosure (in the app)
The sheet's Android line is `sheetAndroid` in `assets/js/en-route-share.js`. It is shown before the system prompt:

> AssembleAtEase collects your location from when you tap On My Way to when you tap Arrived, even when the app is closed or not in use.

## Android: Data safety
- Location: Precise location and Approximate location, collected, optional, purpose App functionality.
- Shared: no. On Android the position goes only to our server, and the estimate is computed there from distance. The owner's map loads public OpenStreetMap tiles for the area on screen, with no Easer identity attached, and it is listed under "Maps and routing" in `privacy.html`. Not verified: whether Play counts those tile requests as sharing. General Counsel confirms this answer before submitting.
- Encrypted in transit: yes, HTTPS only, at the pinned URL. Nothing about the position is written on the phone: the token and the one point stay in memory (`mobile/android/app/src/main/java/com/assembleatease/easer/EnRouteShareService.java`).
- Deletion: the app's existing account-deletion answer stays as it is. The position itself is deleted automatically when sharing stops.
- Match these answers to the live `privacy.html` before submitting.

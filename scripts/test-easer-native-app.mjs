#!/usr/bin/env node
// Easer native iPhone app, 2026-10-08. Owner: "this must only be the app, it should
// not interfere with anything on the web ... it needs to be properly rebuilt, feels
// like an app". The app is native SwiftUI and reads the existing server. This guard
// holds the contract between the two, because nothing compiles the Swift here:
//   - every endpoint and server field the app reads exists, under that exact name
//   - the app never decides a business rule the server owns (availability, money)
//   - it is Easer-only and never loads the website as its interface

import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { MAX_UPLOAD_BYTES, IMAGE_MAX_EDGE_PX } from '../api/_upload-limits.js';
import { EASER_STAGE, EASER_DROP_REASONS, EASER_DECLINE_REASONS } from '../api/_source-of-truth.js';
import { assertFrameSpec, assertPhotos, frameWords } from './lib/app-store-frames-spec.mjs';

const read = (f) => readFileSync(f, 'utf8');
const APP = 'mobile/ios/App/App';
const swiftFiles = readdirSync(APP).filter(f => f.endsWith('.swift'));
// Spanish (scripts/test-ios-spanish.mjs) wraps on-screen phrases in String(localized:); the
// wiring checks here read the phrase itself.
const unwrapLocalized = (s) => s.replace(/String\(localized: ("(?:[^"\\\n]|\\.)*")\)/g, '$1');
const swift = Object.fromEntries(swiftFiles.map(f => [f, unwrapLocalized(read(`${APP}/${f}`))]));
// Code both iPhone apps share (mobile/ios/Shared, 2026-10-13) is read as part of
// the Easer file it came from, so every check below still covers it.
swift['EaserSupport.swift'] += '\n' + read('mobile/ios/Shared/AppFoundation.swift');
swift['EaserAPI.swift'] += '\n' + read('mobile/ios/Shared/APIClient.swift');
const all = Object.values(swift).join('\n');

// ── 1. Native, Easer-only, not the website ───────────────────────────────────
assert.match(swift['SceneDelegate.swift'], /UIHostingController\(rootView: EaserRootView\(\)\)/, 'the app opens native screens');
assert.doesNotMatch(all, /CAPBridgeViewController|WKWebView/, 'no web view is the interface');
// Documents and Stripe pages open in Apple's in-app browser sheet, never as the
// app's own screens and never by sending the Easer out to the Safari app.
for (const [file, text] of Object.entries(swift)) {
  if (file !== 'EaserSupport.swift') assert.doesNotMatch(text, /SFSafariViewController/, `${file}: web pages go through InAppBrowser only`);
}
assert.match(swift['EaserSupport.swift'], /enum InAppBrowser[\s\S]*SFSafariViewController\(url: tagged\(url\)\)/, 'one in-app browser; our own pages are tagged so the site runs them without optional tracking');
assert.match(swift['EaserSupport.swift'], /scheme == "https" \|\| scheme == "http" else \{\s*return \.systemAction/, 'calls, email and Settings keep their system behaviour');
assert.match(swift['EaserViews.swift'], /\.environment\(\\.openURL, InAppBrowser\.action \{[\s\S]{0,160}store\.refresh\(\)/, 'every link in the app opens in the sheet, and closing it refreshes setup status');
assert.match(swift['EaserAccountViews.swift'], /onChange\(of: store\.browserCloses\)[\s\S]{0,400}loadPayouts\(afterStripe: true\)/, 'payout status reloads when the Easer closes Stripe');
assert.doesNotMatch(all, /"\/(book|track|app)(\?|")/, 'no customer booking or customer/Easer chooser in the Easer app');
const plist = read(`${APP}/Info.plist`);
assert.doesNotMatch(plist, /UIMainStoryboardFile|UISceneStoryboardFile/, 'no storyboard creates a web bridge behind the native screens');
for (const key of ['NSCameraUsageDescription', 'NSLocationWhenInUseUsageDescription', 'NSPhotoLibraryUsageDescription']) {
  assert.match(plist, new RegExp(`<key>${key}</key>`), `${key} explains the prompt when it appears`);
}

// ── 2. Every endpoint the app calls exists ───────────────────────────────────
const paths = [...new Set([...all.matchAll(/"(\/api\/[a-z0-9\-/]+)/g)].map(m => m[1]))];
assert.ok(paths.length >= 10, 'the app talks to the existing server');
for (const path of paths) assert.ok(existsSync(`${path.slice(1)}.js`), `${path} exists on the server`);

// ── 3. Field names match the server responses exactly ────────────────────────
const assignments = read('api/booking/my-assignments.js');
for (const field of ['_pay_estimate_lo', '_offer_token', '_offer_expires_at', '_offer_location', '_can_decline', '_booking_items', '_custom_quote', '_crew_role', 'newOffersAllowed', 'assembler_accepted_at', 'customer_phone']) {
  assert.ok(all.includes(`"${field}"`), `app reads ${field}`);
  assert.ok(assignments.includes(field), `${field} is sent by my-assignments`);
}
const earnings = read('api/assembler/_earnings.js');
for (const field of ['awaiting_payout_cents', 'paid_cents', 'on_hold_cents', 'total_earned_cents', 'completed_jobs', 'status_label', 'status_message', 'amount_cents', 'earned_at', 'booking_id']) {
  assert.ok(all.includes(`"${field}"`), `app reads ${field}`);
  assert.ok(earnings.includes(field), `${field} is sent by earnings`);
}
assert.doesNotMatch(all, /pending_cents/, 'no invented earnings field (an earlier draft showed $0.00 from one)');
const readiness = read('api/assembler/readiness.js');
for (const field of ['isReady', 'missingItems', 'suspended']) assert.ok(readiness.includes(field) && all.includes(`"${field}"`), `readiness ${field}`);
const notices = read('api/assembler/notifications.js');
const noticeShape = notices.slice(notices.indexOf('function formatNotification'), notices.indexOf('export default'));
for (const field of ['title', 'detail', 'createdAt', 'read', 'bookingId']) {
  assert.match(noticeShape, new RegExp(`\\b${field}\\b[,:]`), `notification ${field} is sent`);
  assert.ok(all.includes(`"${field}"`), `app reads notification ${field}`);
}

// ── 4. The server decides; the app renders ───────────────────────────────────
const store = swift['EaserStore.swift'];
for (const stage of Object.values(EASER_STAGE)) assert.ok(store.includes(`"stage": "${stage}"`), `status step ${stage} uses the server's stage name`);
assert.match(swift['EaserAPI.swift'], /rpc\/update_own_easer_profile_safe/, 'availability uses the same protected function as the website');
assert.doesNotMatch(all, /"PATCH"|rest\/v1\/profiles[^"]*"[^)]*PATCH/, 'the app never writes the profile table directly');
assert.ok(store.indexOf('/api/booking/upload-evidence') < store.indexOf('/api/booking/assembler-complete'), 'photo first, then completion');
assert.match(store, /"evidenceType": "completion_photo"/);
// The server sets the count; the app requires every remaining photo before it
// asks the server to complete the job.
for (const field of ['_completion_photo_count_known', '_required_completion_photo_count', '_completion_photo_remaining_count']) {
  assert.ok(assignments.includes(field) && all.includes(`"${field}"`), `server photo count ${field} is sent and read`);
}
assert.match(store, /guard currentJob\.completionPhotoCountKnown,[\s\S]*?let remaining = currentJob\.remainingCompletionPhotoCount/, 'completion is blocked unless the server photo count is known');
assert.match(store, /for \(index, photo\) in photos\.prefix\(remaining\)\.enumerated\(\)/, 'only the exact server-required number of new photos is uploaded');
assert.match(store, /photos\.count >= remaining/, 'the app refuses completion with too few photos');
assert.match(store, /func sendRequestedPhotos\(_ photos: \[UIImage\], for job: EaserJob\)/, 'post-completion requests can upload every remaining photo');
// Both completion and a post-completion request can collect all photos for
// bookings with more than five units.
const webAssignments = read('assembler/my-assignments.html');
assert.match(webAssignments, /var _completionPhotoCountKnown = false;/, 'the website blocks completion when the count is unknown');
assert.match(webAssignments, /Array\.prototype\.slice\.call\(this\.files \|\| \[\], 0, Math\.max\(0, \(_completionPhotosRemaining \|\| 0\) - _photos\.length\)\)/, 'the website limits selection to the server-required remaining photos');
assert.match(webAssignments, /id="photo-input"[^>]*multiple/, 'the website picker takes several photos');
assert.match(webAssignments, /_photos\.filter\(function \(photo\) \{ return !photo\.uploaded; \}\)/, 'a retried completion on the website sends only photos not yet sent');
assert.match(webAssignments, /id="evidence-req-photo-input"[^>]*multiple/, 'the website evidence-request picker takes several photos');
assert.match(swift['EaserViews.swift'], /MultiPhotoChooser\(photos: \$photos, limit: remainingPhotoCount\)/, 'the app picker is limited by the server-required count');
assert.match(swift['EaserViews.swift'], /case \.requested:\s*done = await store\.sendRequestedPhotos\(photos, for: currentJob\)/, 'the requested-photo screen submits the full selected set');
assert.match(swift['EaserViews.swift'], /PhotosPicker\(selection: \$pickerItems, maxSelectionCount: room/, 'the library picker stops at the remaining room');
assert.match(swift['EaserModels.swift'], /\["requested", "reviewing", "completed"\]/, 'same closure hold as the web dashboard');
assert.match(read('assembler/index.html'), /\['requested', 'reviewing', 'completed'\]\.includes\(currentClosureStatus\)/);
assert.doesNotMatch(all, /\* ?0\.(3|7|25|75)\b|platformFee|platform_fee|getPlatformFeePct/, 'the app never computes pay; it shows the server estimate');
assert.doesNotMatch(all, /(grossCents|netCents|feeCents)\s*[-+*/]\s*[A-Za-z(]/, 'instant payout amounts are shown as the server priced them, never recalculated');

// ── 5. Photo limits are the server's ─────────────────────────────────────────
assert.match(swift['EaserSupport.swift'], new RegExp(`maxEdgePixels: CGFloat = ${IMAGE_MAX_EDGE_PX}\\b`));
assert.match(swift['EaserSupport.swift'], new RegExp(`maxUploadBytes = ${MAX_UPLOAD_BYTES}\\b`));

// ── 6. Session, sign-in and push ─────────────────────────────────────────────
assert.match(swift['EaserSupport.swift'], /kSecClassGenericPassword/, 'the session is kept in the Keychain');
assert.doesNotMatch(all, /UserDefaults[^\n]*(session|token|access)/i, 'no token in plain app storage');
assert.match(swift['EaserAPI.swift'], /grant_type[\s\S]*refresh_token/, 'an expired session refreshes instead of stranding the Easer');
const webConfig = read('config.js');
const supabaseUrl = webConfig.match(/https:\/\/[a-z0-9]+\.supabase\.co/)?.[0];
const publicKey = webConfig.match(/sb_publishable_[A-Za-z0-9_]+/)?.[0];
assert.ok(supabaseUrl && publicKey, 'website sign-in config found');
assert.ok(all.includes(supabaseUrl) && all.includes(publicKey), 'the app signs in through the same project as the website');
assert.match(store, /guard me\.role == "assembler"/, 'Easer accounts only');
assert.match(store, /"platform": "ios"/);
assert.match(store, /"DELETE", "\/api\/assembler\/native-push-register"/, 'signing out stops this phone receiving the Easer\'s jobs');
assert.match(swift['AppDelegate.swift'], /Messaging\.messaging\(\)\.apnsToken = deviceToken/);
assert.match(swift['AppDelegate.swift'], /path\(forResource: "GoogleService-Info", ofType: "plist"\) != nil/, 'runs without Firebase config instead of crashing');
assert.match(store, /\/api\/assembler\/request-account-closure/, 'an Easer can start account deletion inside the app');

// ── 7. Project wiring ────────────────────────────────────────────────────────
const pbx = read('mobile/ios/App/App.xcodeproj/project.pbxproj');
for (const file of swiftFiles) assert.match(pbx, new RegExp(`/\\* ${file.replace('.', '\\.')} in Sources \\*/,`), `${file} is compiled`);
assert.match(pbx, /PrivacyInfo\.xcprivacy in Resources \*\/,/, 'privacy manifest ships in the app');
assert.doesNotMatch(pbx, /IPHONEOS_DEPLOYMENT_TARGET = 1[0-6]\./, 'iOS 17 minimum, matching the screens used');
const privacy = read(`${APP}/PrivacyInfo.xcprivacy`);
assert.match(privacy, /<key>NSPrivacyTracking<\/key>\s*<false\/>/);
assert.match(privacy, /NSPrivacyAccessedAPICategoryUserDefaults[\s\S]*CA92\.1/);
// Same eight data types as the App Privacy answers published in App Store Connect (2026-10-09).
for (const type of ['Name', 'EmailAddress', 'PhoneNumber', 'PreciseLocation', 'PhotosorVideos', 'OtherUserContent', 'UserID', 'DeviceID']) {
  assert.ok(privacy.includes(`<string>NSPrivacyCollectedDataType${type}</string>`), `privacy manifest declares ${type}`);
}
assert.doesNotMatch(privacy, /<key>NSPrivacyCollectedDataTypeTracking<\/key>\s*<true\/>/, 'nothing is used for tracking');
assert.doesNotMatch(all, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u, 'no emoji');

// ── 8a. Full job tree: release, photo requests, damage, customer photos ─────
for (const field of ['_can_self_drop', 'evidence_requested_at', '_evidence_uploaded']) {
  assert.ok(all.includes(`"${field}"`), `app reads ${field}`);
  assert.ok(assignments.includes(field), `${field} is sent by my-assignments`);
}
const dropJob = read('api/booking/drop-job.js');
// The server's list is EASER_DROP_REASONS. The two size releases need the
// size-report photo form, which the app does not have yet (backlog
// IOS-SIZE-REPORT-FORM), so the app offers every other reason, in order.
assert.match(dropJob, /easerDropReason\(reason\)/, 'drop-job validates against the source of truth');
const serverReasons = EASER_DROP_REASONS.filter(r => !r.sizeRelease).map(r => r.label);
const appReasons = JSON.parse(store.match(/releaseReasons = (\[[^\]]+\])/)[1]);
assert.deepEqual(appReasons, serverReasons, 'release reasons are the server\'s list');
assert.match(store, /"preview": true/, 'the reliability cost is shown before releasing');
assert.match(swift['EaserModels.swift'], /status == "confirmed" && selfDropAllowed/, 'release offered only before travel, as on the web');
const webAssign = read('assembler/my-assignments.html');
for (const sentence of [
  'You accepted this job less than 15 minutes ago, so cancelling now has no reliability strike.',
  'The job is more than 24 hours away, so cancelling now has no reliability strike.',
  ' This cancellation will pause new jobs until AssembleAtEase reviews your account.',
]) {
  assert.ok(webAssign.includes(sentence) && swift['EaserModels.swift'].includes(sentence), `release warning matches the web: ${sentence.trim()}`);
}
const evidenceTypes = read('api/booking/upload-evidence.js');
for (const type of ['completion_photo', 'damage_claim']) assert.ok(evidenceTypes.includes(`'${type}'`) && store.includes(`"${type}"`), `evidence type ${type}`);
assert.match(evidenceTypes, /damage_claim' && cleanNotes\.length < 10/);
assert.match(all, /count >= 10/, 'damage report asks for the same minimum description as the server');

// ── 8b. Profile photo and logo ──────────────────────────────────────────────
assert.match(swift['EaserAPI.swift'], /select", value: "[^"]*profile_photo/, 'profile photo is read');
assert.match(swift['EaserAPI.swift'], /"profile_photo": dataURL/, 'profile photo saved through the protected function');
const profilePage = read('assembler/profile.html');
assert.match(profilePage, /const MAX = 384;/);
assert.match(profilePage, /photoBase64\.length > 350000/);
assert.match(swift['EaserSupport.swift'], /maxEdgePixels: CGFloat = 384\b[\s\S]*maxDataURLLength = 350000\b/, 'same profile photo size as the website');
const logoAsset = readFileSync(`${APP}/Assets.xcassets/AAELogo.imageset/AAELogo.jpg`);
assert.ok(logoAsset.equals(readFileSync('images/logo.jpg')), 'the in-app logo is the real AAE logo file');
assert.match(swift['EaserSupport.swift'], /Image\("AAELogo"\)/);
assert.doesNotMatch(all, /wrench\.and\.screwdriver/, 'no stand-in symbol where the logo belongs');

// ── 8c. Account, profile and payouts ────────────────────────────────────────
const webFields = read('assets/js/app.js').match(/EASER_BOOTSTRAP_PROFILE_FIELDS = \[([\s\S]*?)\]/)[1].match(/'([a-z_]+)'/g).map(f => f.replace(/'/g, ''));
const appFields = swift['EaserAPI.swift'].match(/name: "select", value: "([^"]+)"/)[1].split(',');
for (const field of appFields) assert.ok(webFields.includes(field), `profile column ${field} is one the website already reads (an unreadable column would break sign-in)`);
assert.match(swift['EaserAPI.swift'], /email: \(user\["email"\] as\? String\)/, 'email comes from the sign-in response');
assert.match(swift['EaserAPI.swift'], /auth\/v1\/recover[\s\S]*\/auth\/set-password/, 'password reset returns to the same page as the website');
const payoutsPage = read('assembler/payouts.html');
const webMethods = [...payoutsPage.matchAll(/<option value="([a-z]+)">([^<]+)<\/option>/g)].map(m => [m[1], m[2]]);
const appMethods = [...store.matchAll(/PayoutMethod\(value: "([a-z]+)", label: "([^"]+)"\)/g)].map(m => [m[1], m[2]]);
assert.deepEqual(appMethods, webMethods, 'payout methods are the website\'s list');
assert.match(store, /"acknowledgedFeeCents": Int\(quote\.feeCents\.rounded\(\)\)/, 'instant payout sends the fee the Easer was shown');
assert.match(swift['EaserModels.swift'], /instantAvailable"\) \?\? false\) && \(c\.bool\("eligible"\)/, 'instant payout shown only when the server says it can be sent');
const smsApi = read('api/assembler/sms-preference.js');
for (const field of ['enabled', 'hasPhone', 'optedOut']) assert.ok(smsApi.includes(field) && swift['EaserModels.swift'].includes(`"${field}"`), `text alert ${field}`);
assert.match(swift['EaserViews.swift'], /alertsNeeded: Bool \{ store\.alertsChecked && store\.alertsAuthorized != true \}/, 'the notifications notice waits for iOS to answer, so it never flashes on launch');
assert.doesNotMatch(all, /opens in Safari/, 'no mechanics in customer- or Easer-facing copy');
assert.match(swift['EaserModels.swift'], /case "starter": return "Starter Pro"/);
assert.match(profilePage, /starter: 'Starter Pro'/, 'level labels match the website');

// ── 8d. Audit fixes (2026-10-09) ────────────────────────────────────────────
assert.match(store, /loadedOnce = true[\s\S]{0,700}?await pushTokenChanged\(PushRelay\.shared\.fcmToken\)/, 'job alerts register after the profile loads, not only when the token changes');
assert.match(swift['AppDelegate.swift'], /PushRelay\.shared\.arrivals \+= 1/, 'an alert arriving while the app is open reloads the jobs');
assert.match(swift['EaserViews.swift'], /reloadedFor == id/, 'tapping an alert for a job not yet loaded reloads once, then says it is gone');
assert.match(swift['EaserViews.swift'], /if store\.appActive \{ await store\.refreshJobs\(\) \}/, 'the open app keeps offers current');
assert.match(store, /sorted \{ \$0\.startSortKey < \$1\.startSortKey \}/, 'Up next is the soonest job, not the most recently assigned');
assert.match(assignments, /order\('assigned_at', \{ ascending: false \}\)/, 'the server order is by assignment, which is why the app sorts');
for (const code of ['agreement_update_available', 'new_offers_paused']) {
  assert.ok(assignments.includes(`'${code}'`) && swift['EaserModels.swift'].includes(`"${code}"`), `paused-offer reason ${code} comes from the server`);
}
assert.doesNotMatch(swift['EaserViews.swift'], /Open Account to see what is needed/, 'no pointer to a screen that does not have the answer');
assert.match(store, /func payText\(for job: EaserJob\)[\s\S]*earning\(for: job\)/, 'finished jobs show the recorded earning, not "Pay to be confirmed"');
assert.match(assignments, /status === BOOKING_STATUS\.COMPLETED && !b\._return_visit_open\) return;/, 'the server sends no estimate for completed jobs');

// ── 8e. Speed: each part of the screen shows when its data arrives ────────────
assert.match(store, /withTaskGroup\(of: LoadedPart\.self\)/, 'screens load progressively');
assert.match(store, /for await part in group/, 'results are applied as they arrive, not after the slowest one');

// ── 8f. Onboarding inside the app (2026-10-09) ──────────────────────────────
// "Finish setup" used to open the website in Safari, which is not signed in, so a
// new Easer could not finish. The app now signs the agreement itself.
const verify = read('api/assembler/verification-link.js');
for (const field of ['contractorAgreementSigned', 'codeOfConductAccepted', 'fullName', 'verificationUrl', 'alreadyVerified', 'requiresAgreement', 'identityVerified']) {
  assert.ok(verify.includes(field) && all.includes(`"${field}"`), `onboarding field ${field} matches the server`);
}
assert.match(verify, /auth\.startsWith\('Bearer '\)/, 'the endpoint accepts the app session');
const verifyPage = read('assembler/verify-identity.html');
for (const sentence of [
  'I have read the Independent Contractor Agreement in full and agree to be legally bound by its terms.',
  'and I understand identity verification is required before I can receive jobs.',
]) {
  assert.ok(verifyPage.replace(/<[^>]+>/g, '').includes(sentence) && swift['EaserViews.swift'].includes(sentence), `consent wording matches the website: ${sentence}`);
}
assert.doesNotMatch(all, /Site\.page\("\/assembler\/verify-identity"\)/, 'identity check starts from the app session, not a signed-out web page');
assert.match(swift['EaserViews.swift'], /if !store\.needsSetup \{ AvailabilityCard\(\) \}/, 'no online switch the server would refuse while setup is unfinished');
// One place for each thing (owner, 2026-10-09: "there should not be 2 areas to do the same thing").
const once = (pattern, what) => assert.equal((all.match(pattern) || []).length, 1, `${what} appears exactly once`);
once(/Toggle\("Available for jobs"/g, 'the online switch (Today)');
once(/NavigationLink\s*\{\s*PayoutsView\(\)/g, 'the Payouts menu entry (Earnings)');
// Contextual openings (an inbox item about payouts, the "Set up payouts" action) are the
// action itself, not a second menu: the required action presents it as a sheet, the
// inbox item's own button pushes it.
assert.equal((all.match(/NavigationStack \{ PayoutsView\(\) \}/g) || []).length, 1, 'Payouts opens as a sheet only from the required action');
once(/NavigationLink\(label\) \{ PayoutsView\(\) \}/g, 'the inbox item button to Payouts');
once(/\bEarningsHistoryView\(\)/g, 'the earnings history link (Earnings)');
once(/\bAccountHeader\(\)/g, 'the profile header (Account)');
once(/NavigationLink \{ PersonalInfoView\(\) \}/g, 'Personal information (Account)');
assert.doesNotMatch(all, /struct ProfileView\b/, 'no second profile page inside Account');
assert.doesNotMatch(swift['EaserAccountViews.swift'], /identityVerificationLink/, 'identity is a Today setup step, not a second button in Profile');

// ── 8j. A requested profile photo blocks offers until uploaded (migration 108) ─
const m108 = read('api/migrations/108_profile_photo_request.sql');
assert.match(m108, /ADD COLUMN IF NOT EXISTS profile_photo_requested_at TIMESTAMPTZ/);
assert.match(m108, /NEW\.profile_photo IS DISTINCT FROM OLD\.profile_photo THEN\s*NEW\.profile_photo_requested_at := NULL;/, 'uploading a photo clears the request in the database');
assert.ok('profiles_zz_clear_photo_request' > 'profiles_guard_self_update', 'the clearing trigger runs after the self-update guard');
assert.match(m108, /OR v_profile\.profile_photo_requested_at IS NOT NULL/, 'the assignment trigger agrees with readiness');
assert.match(read('api/_easer-readiness.js'), /if \(flags\.profilePhotoRequested\) missingItems\.push\('New profile photo requested'\)/, 'readiness, the one rule, blocks offers');
const updateApi = read('api/assembler/update.js');
assert.match(updateApi, /profile_photo_requested_at: new Date\(\)\.toISOString\(\),[\s\S]{0,120}is_available: false,/, 'the request takes the Easer offline');
assert.match(updateApi, /sendPushToUser\(assemblerId, \{\s*title: 'New profile photo needed'/, 'and reaches their phone');
assert.match(read('api/assembler/notifications.js'), /easer_photo_request: notice\('New profile photo needed'/, 'and their inbox');
assert.match(swift['EaserViews.swift'], /Button\("Upload new photo"\) \{ uploadingPhoto = true \}/, 'Today offers the upload right there');
assert.match(store, /setProfilePhoto\(dataURL\)[\s\S]{0,400}await refresh\(\)/, 'the requirement clears on screen after upload');

// ── 8k. "No connection" only when there is none ────────────────────────────
const apiSwift = swift['EaserAPI.swift'];
assert.match(apiSwift, /case \.cancelled:\s*throw AppError\.cancelled/, 'a cancelled refresh is never shown as no connection');
assert.match(apiSwift, /case \.notConnectedToInternet, \.networkConnectionLost/, 'no connection means the network is actually gone');
assert.match(apiSwift, /A dropped read is retried once, quietly/, 'a dropped read is retried before anything is shown');
assert.match(store, /\(error as\? EaserError\)\?\.isCancelled != true/, 'a cancelled load never becomes a problem card');
assert.match(swift['EaserViews.swift'], /\.disabled\(blockedReason != nil \|\| working\)[\s\S]{0,200}if let blockedReason \{ Text\(blockedReason\) \}/, 'the Sign button never sits disabled without saying why (Article 14)');
assert.doesNotMatch(swift['EaserViews.swift'], /Button\("Finish setup"\)/, 'no setup button that sends a signed-in Easer to a signed-out browser');
assert.match(store, /status == 403[\s\S]{0,80}jobsLocked = true/, 'an account not approved yet is a status, not "Jobs could not be loaded"');
assert.match(store, /if needsSetup \{\s*setup = try\? await api\.get/, 'approved Easers never call the onboarding endpoint');

// ── 8h. A job the owner assigned can be accepted (2026-10-09) ───────────────
// accept-dispatch requires a token. An owner-assigned job has no dispatch offer,
// only bookings.assignment_token; the app sent only the offer token, so every
// owner-assigned job was refused with "bookingId and token are required".
assert.match(read('api/booking/my-assignments.js'), /assignment_token/, 'the job list carries the assignment token');
assert.match(read('assembler/my-assignments.html'), /b\._offer_token \|\| b\.dispatch_token \|\| b\.assignment_token/, 'the website sends the assignment token');
assert.match(swift['EaserModels.swift'], /acceptToken = offerToken \?\? c\.string\("assignment_token"\)/, 'the app reads it too');
assert.match(store, /if let token = job\.acceptToken \{ body\["token"\] = token \}/, 'and accepts with it');
assert.match(read('api/booking/accept-dispatch.js'), /if \(!bookingId \|\| !token\)/, 'accept still requires a token, so this is load-bearing');

// ── 8i. Copy states the fact and the action, never the reason (2026-10-09) ───
// Owner: "stop explaining to Easer." Every visible string is checked for the
// connectors that carry an explanation. The two legal consent sentences (which
// must match the website word for word) are the only exceptions.
const legalConsent = [
  'I agree to the AssembleAtEase Code of Conduct and Terms of Service, and I understand identity verification is required before I can receive jobs.',
];
const visible = [];
for (const [file, text] of Object.entries(swift)) {
  for (const m of text.matchAll(/(?:Text|Label|Button|NoticeCard|Banner)\(\s*(?:text:\s*)?"([^"]+)"|(?:text|title|detail|description):\s*"([^"]+)"|return "([^"]+)"/g)) {
    const str = m[1] || m[2] || m[3];
    if (str && !legalConsent.includes(str)) visible.push(`${file}: ${str}`);
  }
}
const explaining = /\b(because|so that|so they|so you|until you|while you|in order to|protects you|which means)\b|, so /i;
const offenders = visible.filter(line => explaining.test(line));
assert.deepEqual(offenders, [], `Easer copy explains instead of stating:\n${offenders.join('\n')}`);
const accountViews = swift['EaserAccountViews.swift'];
assert.equal((all.match(/accessibilityLabel\("Change profile photo"\)/g) || []).length, 1, 'one place to change the profile photo');
assert.doesNotMatch(accountViews, /label: "Earned"/, 'earnings total lives on the Earnings tab only');
assert.equal((all.match(/NavigationLink \{ ReviewsView\(\) \}/g) || []).length, 1, 'Reviews sits under the Account header');

// ── 8l. Opens on real content, every inbox item goes somewhere (2026-10-10) ──
// Owner: jobs popped in a second after launch, the online switch showed off and
// flipped on, the job-texts switch did the same, and inbox items for payouts and
// the policy did nothing. Each had one cause; each is held here.
assert.match(store, /guard api\.session != nil else \{ phase = \.signedOut; return \}\s*restoreSnapshot\(\)\s*phase = \.signedIn/, 'the app opens on the last answers it had (stale-while-revalidate)');
assert.match(store, /private func endSession[\s\S]{0,80}cache\?\.clear\(\)/, 'the device copy is removed on sign-out');
assert.match(swift['EaserSupport.swift'], /completeFileProtectionUntilFirstUserAuthentication/, 'the device copy uses iOS data protection');
for (const path of ['/api/assembler/sms-preference', '/api/assembler/required-actions']) {
  assert.ok(store.includes(`fetch("${path}"`), `${path} loads with everything else, not when a screen opens`);
}
assert.match(swift['EaserViews.swift'], /if store\.availabilityBusy \|\| store\.profile == nil \{\s*ProgressView\(\)/, 'the online switch never shows off before the profile is known');
const inboxApi = read('api/assembler/notifications.js');
assert.match(inboxApi, /const action = actionFor\(row, announcements\);/, 'every inbox item says where it goes');
assert.doesNotMatch(inboxApi, /A new update is available/, 'no item that says nothing');
assert.match(inboxApi, /`required_action:\$\{actionKey\}`/, 'a required action is one inbox item, not an email copy and a push copy');
assert.match(swift['EaserViews.swift'], /switch notice\.action \{\s*case "job":/, 'the app opens what the item is about');
assert.match(store, /\/api\/assembler\/acknowledge-announcement/, 'a policy can be acknowledged in the app');
assert.match(read('api/_announcements.js'), /rule: a\.target_rule \|\| null/, 'the server says which rule an action came from');
assert.match(swift['EaserViews.swift'], /Button\("Opens at \\\(opens\)"\)/, 'a step not open yet says when it opens instead of failing on tap');
assert.match(swift['EaserModels.swift'], /_stage_availability/, 'the server decides when each step opens');

// ── 8m. Review of build 15 screenshots (2026-10-11) ─────────────────────────
// The map drew nothing until it knew the place, so its lookup (attached to that
// nothing) never ran: a placeholder must be on screen from the start.
assert.match(swift['EaserViews.swift'], /\} else if coordinate == nil \{\s*RoundedRectangle/, 'the map has something on screen while it looks the place up');
assert.match(swift['EaserViews.swift'], /\.listRowBackground\(Color\.clear\)\s*\.listRowSeparator\(\.hidden\)/, 'no stray line under the Jobs picker');
assert.match(read('api/assembler/connect-status.js'), /if \(await isDemoEaser\(sb, user\.id\)\) \{[\s\S]{0,80}demo: true/, 'a demo account is told payouts are not set up, not offered live setup');
assert.match(swift['EaserAccountViews.swift'], /if let connect = store\.connect, connect\.demo \{/, 'the Payouts screen shows the demo state');
// A new phone is sent in one form (+1XXXXXXXXXX) to the code endpoint, never
// written by the details save (scripts/test-easer-phone-verification.mjs).
assert.match(swift['EaserAccountViews.swift'], /let target = Format\.e164\(phone\) \?\? phone/, 'a phone is sent in one form however it is shown');
assert.doesNotMatch(store, /updates\["phone"\]/, 'the details save never writes the phone');

// ── 8n. Profile reads like a profile, not a locked form (2026-10-11) ────────
// Owner: "contact details should look better than the things with a bunch of
// locks"; the email showed on Account and again in Profile; "job alerts on" next
// to "texts off" read as a contradiction.
assert.match(accountViews, /if locked \{\s*LabeledContent\("Name"/, 'verified details are plain, readable text');
assert.match(accountViews, /LabeledContent\("Location", value: location\)/, 'city, state and ZIP are one line');
assert.match(accountViews, /checkmark\.seal\.fill/, 'verified shows as a badge beside the name');
assert.equal((all.match(/LabeledContent\("Email"/g) || []).length, 1, 'the email appears once, in Profile');
assert.doesNotMatch(swift['EaserViews.swift'], /Text\(email\)/, 'the Account header does not repeat the email');

// ── 8o. One Account, reasons on decline, a real completion (2026-10-11) ─────
// Owner: "account and profile feels like a double account"; "when updating phone
// there's no save button"; "full name must be centered with the tier level";
// "app notifications and text messages are still there even if it's on or off";
// "when an Easer declines an offer there's nothing asking why".
assert.doesNotMatch(swift['EaserViews.swift'], /Label\("(App notifications|Text messages|Job alerts)"/, 'no notification switches in Account: notifications are required, job texts are a Today setup step');
// Owner, same day: "no edit nothing on phone number, no save ... the phone number
// is out of line with the other information". Every detail is one aligned row;
// the phone opens its own screen with its button above the keyboard (Send code,
// then Confirm, since 2026-10-12: a new number is confirmed by a texted code).
assert.match(accountViews, /NavigationLink \{ PhoneChangeView\(\) \} label: \{ LabeledContent\("Phone"/, 'the phone is an aligned row that opens its own edit screen');
assert.match(accountViews, /\.safeAreaInset\(edge: \.bottom\) \{[\s\S]{0,500}Text\("Save"\)[\s\S]{0,200}PrimaryButtonStyle\(enabled: canSave\)/, 'Save is a full-width button above the keyboard, always visible');
assert.match(accountViews, /\.safeAreaInset\(edge: \.bottom\) \{[\s\S]{0,400}Text\(sentTo == nil \? "Send code" : "Confirm"\)[\s\S]{0,200}PrimaryButtonStyle\(enabled: ready\)/, 'the phone screen button sits above the keyboard');
assert.doesNotMatch(accountViews, /struct LabeledField\b|TextField\([^)]*\)[\s\S]{0,40}\.frame\(width: 90/, 'no inline text box breaking the row alignment');
assert.match(accountViews, /\.overlay\(alignment: \.trailing\) \{\s*if verified/, 'the verified badge sits outside the name, so the name stays centered');
const decliningPage = read('assembler/my-assignments.html');
// The website draws EASER_DECLINE_REASONS from the server (my-assignments
// answer); the app carries the same codes and words, except the size report,
// which needs the photo form the app does not have yet (IOS-SIZE-REPORT-FORM).
assert.match(decliningPage, /var reasonList = \(lists && lists\.decline\) \|\| \[\];/, 'the website draws the server\'s list');
const webReasons = EASER_DECLINE_REASONS.filter(r => r.offered !== false && !r.opensSizeReport).map(r => [r.code, r.easerLabel]);
const appDeclineReasons = [...store.matchAll(/DeclineReason\(code: "([a-z_]+)", label: "([^"]+)"\)/g)].map(m => [m[1], m[2]]);
assert.ok(webReasons.length >= 6, 'server decline reasons found');
assert.deepEqual(appDeclineReasons, webReasons, 'decline reasons are the website\'s list');
assert.match(swift['EaserViews.swift'], /confirmationDialog\("Why are you declining\?"/, 'declining asks why');
assert.match(swift['EaserViews.swift'], /Button\("Decline without a reason"\)/, 'a reason is never required to decline');
const declineApi = read('api/booking/decline-dispatch.js');
assert.match(declineApi, /easerDeclineReason\(reason\)\?\.ownerLabel/, 'decline-dispatch labels reasons from the source of truth');
for (const [code] of appDeclineReasons) assert.ok(EASER_DECLINE_REASONS.find(r => r.code === code)?.ownerLabel, `the owner sees a label for ${code}`);
assert.doesNotMatch(declineApi, /esc\(String\(reason\)/, 'the owner never sees a raw reason code');
assert.match(store, /notificationOccurred\(\.success\)\s*justCompleted = CompletedJob/, 'completing a job is felt and shown');
assert.match(swift['EaserViews.swift'], /if mode == \.completion, let done = store\.justCompleted, done\.id == job\.id/, 'the completion screen replaces the photo form in the same sheet');
assert.match(store, /if let known = knownOfferIDs, !offerIDs\.subtracting\(known\)\.isEmpty, appActive/, 'a new offer is felt while the app is open, never on first load');
assert.doesNotMatch(all, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u, 'no emojis');

// ── 8g. Offline is not unfinished setup (2026-10-09) ────────────────────────
// The server counts being offline as "not ready" (isReady false). The app hid
// the online switch, and refused to go online, whenever isReady was false, so
// a fully set-up Easer could never go online. Setup is decided by
// requirementsReady (every step except going online); the switch fixes the rest.
const readinessApi = read('api/assembler/readiness.js');
assert.match(readinessApi, /requirementsReady: typeof readiness\.requirementsReady === 'boolean'/, 'the server says whether setup, apart from going online, is done');
assert.match(store, /if let done = r\.requirementsReady \{ return done \}/, 'setup is decided by requirementsReady, never by isReady');
assert.match(store, /var needsSetup: Bool \{ jobsLocked \|\| setupComplete == false \}/);
assert.doesNotMatch(store, /if !ready\.isReady/, 'going online is never refused for being offline');
assert.match(store, /func setAvailable[\s\S]{0,700}if needsSetup \{/, 'only real setup steps block going online');
const readinessRules = read('api/_easer-readiness.js');
assert.match(readinessRules, /\/job texts\/i\.test\(item\)\)\) publicItems\.push\('Job texts turned on'\)/, 'a missing job-text consent is named to the Easer');
assert.match(readinessRules, /\/availability\|online and available\/i/, 'being offline is named to the Easer');
assert.match(swift['EaserViews.swift'], /Text\("Turn on job texts"\)/, 'the setup card can turn job texts on itself');

// ── 8p. Neutral fallbacks, dashed phones, the job screen's bottom (2026-10-12) ─
// Owner: changing a phone number showed "this job is no longer available" (a
// reply with no reason fell back to a job sentence); "all phone numbers must
// have the - format"; the job's Accept/Decline competed with the tab bar.
const api = swift['EaserAPI.swift'];
const fallbacks = api.slice(api.indexOf('private static func fallback'), api.indexOf('static func query'));
assert.doesNotMatch(fallbacks, /\bjob\b/i, 'a reply with no reason never names a job; the same fallback serves every call');
const support = swift['EaserSupport.swift'];
assert.match(support, /return "\\\(d\.prefix\(3\)\)-\\\(d\.dropFirst\(3\)\.prefix\(3\)\)-\\\(d\.suffix\(4\)\)"/, 'phones are shown as 512-555-0142');
assert.match(support, /supportPhoneDisplay = "\d{3}-\d{3}-\d{4}"/, 'the support number is shown with dashes');
assert.doesNotMatch(all, /"\(\d{3}\) \d{3}-\d{4}"/, 'no phone shown as (512) 555-0142');
assert.match(accountViews, /Format\.typingPhone\(value\)/, 'a phone is dashed as it is typed');
assert.match(swift['EaserViews.swift'], /\.toolbar\(\.hidden, for: \.tabBar\)/, 'the job screen gives its action panel the bottom of the screen');
assert.doesNotMatch(swift['EaserViews.swift'], /ContentUnavailableView\("This job is no longer available", systemImage: "briefcase",\s*description: Text\("This job is no longer available\."\)\)/, 'no sentence said twice');

// ── 8q. The job's items read as the server sends them (2026-10-12) ──────────
// _booking_items is grouped ([{ label, items: [{ name, quantity, isAddOn,
// subgroup }] }]). The app decoded each GROUP as an item, so every job listed
// "Item" once per service and no add-on was ever shown.
const itemsLoader = read('api/booking/_booking-items.js');
assert.match(itemsLoader, /\(\{ label, items \}\)/, 'the server groups items by service');
for (const key of ['name', 'quantity', 'isAddOn', 'subgroup']) assert.match(itemsLoader, new RegExp(`\\b${key}:`), `the server sends ${key}`);
const models = swift['EaserModels.swift'];
assert.match(models, /struct JobItemGroup: Decodable[\s\S]{0,400}c\.contains\(DynamicKey\("items"\)\)[\s\S]{0,200}c\.string\("label"\)/, 'the app reads each group and its label');
assert.match(models, /isAddOn = c\.bool\("isAddOn"\)/, 'add-ons are read');
assert.match(models, /detail = c\.string\("subgroup"\)/);
assert.match(models, /decodeIfPresent\(\[JobItemGroup\]\.self, forKey: DynamicKey\("_booking_items"\)\)/, 'the job list holds groups, not a flat guess');
assert.match(models, /per\\s\+\(\\d\+\)/, 'a pack counts as its pieces, as on the website');
assert.match(read('assembler/my-assignments.html'), /\/\\\(\\s\*per\\s\+\(\\d\+\)\\s\+\[\^\)\]\*\\\)\/i/, 'the website uses the same pack rule');
assert.match(swift['EaserViews.swift'], /if item\.isAddOn \{\s*Text\("Add-on"\)/, 'an add-on is marked as one');
assert.match(swift['EaserViews.swift'], /if let work = job\.workSummary/, 'the job card shows the work at a glance');
// Owner: "easer should have furniture information rather than just the
// Furniture Assembly name". The job screen leads with the items too.
assert.match(swift['EaserViews.swift'], /Text\(job\.title\)\.font\(\.title2\.bold\(\)\)[\s\S]{0,120}if let work = job\.workSummary \{\s*Text\(work\)/, 'the job screen names the items under the service');

// ── 8r. An assigned job is not "on your schedule" until accepted (2026-10-12) ─
// Owner: the inbox said "A job has been added to your schedule" for a job the
// app showed as "Waiting for you to accept"; the push printed 2026-10-15.
const noticeCopy = read('api/assembler/notifications.js');
const assignCopy = noticeCopy.match(/assignment_confirmation: notice\(([^)]+)\)/);
assert.ok(assignCopy && !/schedul/i.test(assignCopy[1]), 'an assignment notice never says the job is scheduled');
assert.match(assignCopy[1], /accept/i, 'it says what to do: accept');
// A customer reschedule returns the job to waiting for acceptance; the button
// is Accept, so the notice names it (it said "confirm availability").
const rescheduleCopy = noticeCopy.match(/reschedule_easer_reconfirmation: notice\(([^)]+)\)/);
assert.ok(rescheduleCopy && /accept/i.test(rescheduleCopy[1]) && !/confirm availability/i.test(rescheduleCopy[1]), 'the reschedule notice names the action the app offers');
const assignApi = read('api/booking/assign.js');
assert.match(assignApi, /title: 'New job',\s*body:\s*\(booking\.service \|\| 'Service'\) \+ ' · ' \+ formatAppointmentDateShort\(booking\.date\)/, 'the push shows a readable date');
assert.doesNotMatch(assignApi, /\(booking\.date \|\| ''\)/, 'no raw stored date in a push');

// ── 8s. Location on the way (owner, 2026-12-22) ──────────────────────────────
// Optional, chosen by the Easer, from the Start travel tap until check-in, when-in-use
// only. The server owns every rule (api/_en-route-location.js); the phone holds one
// fix, posts it with the share's own token, and stops sooner, never later.
{
  const { EN_ROUTE_CLIENT_RULES } = await import('../api/_en-route-location.js');
  const enRoute = swift['EaserEnRoute.swift'];
  assert.ok(enRoute, 'EaserEnRoute.swift is part of the app');
  const pbx = read('mobile/ios/App/App.xcodeproj/project.pbxproj');
  assert.match(pbx, /7A1F0C5E0000000000000002 \/\* EaserEnRoute\.swift in Sources \*\/ = \{isa = PBXBuildFile; fileRef = 7A1F0C5E0000000000000001/);
  assert.match(pbx, /files = \([\s\S]*?7A1F0C5E0000000000000002 \/\* EaserEnRoute\.swift in Sources \*\/,[\s\S]*?\);/, 'compiled into the app');

  // When-in-use only; the location background mode is what lets the session made at the tap keep running.
  const modes = (plist.match(/<key>UIBackgroundModes<\/key>\s*<array>([\s\S]*?)<\/array>/) || [])[1] || '';
  assert.deepEqual([...modes.matchAll(/<string>([^<]+)<\/string>/g)].map(m => m[1]).sort(), ['location', 'remote-notification']);
  assert.doesNotMatch(plist, /NSLocationAlways/, 'never asks for Always');
  const purpose = (plist.match(/<key>NSLocationWhenInUseUsageDescription<\/key>\s*<string>([^<]+)<\/string>/) || [])[1] || '';
  for (const words of [/on the way/, /check in/, /arrival estimate/, /without it/]) assert.match(purpose, words, `the prompt says ${words}`);
  assert.doesNotMatch(purpose, /track|monitor/i);
  assert.ok(JSON.parse(read('mobile/ios/Localization/es.json')).infoPlist[purpose], 'the prompt has its Spanish');
  assert.doesNotMatch(all, /requestAlwaysAuthorization|allowsBackgroundLocationUpdates|SignificantLocationChanges|CLMonitor\b|CLVisit|startMonitoringVisits|startUpdatingLocation/,
    'no Always permission, no always-on updates, no geofences or visits');

  // A function's body, from its signature to its closing brace at the same indent.
  const body = (src, signature) => {
    const at = src.indexOf(signature);
    assert.ok(at >= 0, `found: ${signature}`);
    const indent = src.slice(src.lastIndexOf('\n', at) + 1, at).match(/^\s*/)[0];
    const end = src.indexOf(`\n${indent}}`, at);
    return src.slice(at, end + indent.length + 2);
  };
  // The background session is made only at a tap (arm, begin) or when iOS relaunches a running share.
  const sessions = [...enRoute.matchAll(/CLBackgroundActivitySession\(\)/g)].map(m => {
    const before = enRoute.slice(0, m.index);
    return [...before.matchAll(/func (\w+)\(/g)].pop()[1];
  });
  assert.deepEqual([...new Set(sessions)].sort(), ['arm', 'begin', 'resumeAfterRelaunch']);
  assert.equal((all.match(/CLBackgroundActivitySession\(\)/g) || []).length, sessions.length, 'and nowhere else in the app');
  assert.match(body(enRoute, 'private func arm(_ jobID: String)'), /applicationState == \.active/, 'arm makes the session only while the app is on screen');
  assert.match(body(enRoute, 'func begin('), /if activity == nil \{[\s\S]*?applicationState == \.active/, 'a share that opens in the background without a session starts nothing');
  for (const signature of ['private func arm(_ jobID: String)', 'func prepare(', 'func begin(', 'func resumeAfterRelaunch()']) {
    assert.match(body(enRoute, signature), /#if SCREENSHOT_FIXTURES/, `${signature} does nothing in the screenshot build`);
  }
  assert.match(enRoute, /CLLocationUpdate\.liveUpdates\(\.automotiveNavigation\)/);
  assert.match(body(enRoute, 'func end('), /activity\?\.invalidate\(\)[\s\S]*EnRouteVault\.clear\(\)/, 'stopping ends the session and forgets the share');

  // One fix, in memory; the saved share holds no position of the Easer's.
  assert.match(enRoute, /private var latest: CLLocation\?/);
  assert.doesNotMatch(enRoute, /\[CLLocation\]|\[CLLocationCoordinate2D\]|Array<CLLocation|UserDefaults|FileManager/, 'no list of points and nothing written but the Keychain item');
  const record = body(enRoute, 'struct Record: Codable');
  assert.deepEqual([...record.matchAll(/let (\w+):/g)].map(m => m[1]), ['bookingID', 'token', 'endsAt', 'rules', 'destinationLat', 'destinationLng'],
    'the saved share is the job and its token, never a position of the Easer');
  assert.match(enRoute, /kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly/);
  assert.match(body(enRoute, 'func resumeAfterRelaunch()'), /case \.found\(let record\) = EnRouteVault\.load\(\)/, 'before the first unlock the Keychain reads as unreadable and nothing is touched');

  // The server's rules, never the phone's: no rule value is written in the code.
  const code = enRoute.replace(/\/\/[^\n]*/g, '').replace(/"(?:[^"\\\n]|\\.)*"/g, '""');
  const ruleValues = new Set(Object.values(EN_ROUTE_CLIENT_RULES).flatMap(v => [v, v * 60]));
  const literals = [...code.matchAll(/(?<![\w.])(\d+(?:\.\d+)?)(?![\w.])/g)].map(m => Number(m[1]));
  assert.deepEqual(literals.filter(n => ruleValues.has(n)), [], 'no interval, distance, accuracy or time limit of its own');
  const fields = [...body(enRoute, 'struct EnRouteRules').matchAll(/let (\w+): Double/g)].map(m => m[1]);
  assert.deepEqual(fields.sort(), Object.keys(EN_ROUTE_CLIENT_RULES).sort(), 'every rule the server sends, under its own name');
  assert.match(enRoute, /rules\.usable/, 'a reply without the rules starts nothing');

  // Points: the share's token through its own request, never the sign-in.
  const endpoint = read('api/booking/en-route-location.js');
  assert.match(endpoint, /const TRIP_TOKEN_HEADER = 'x-aae-trip-token'/);
  assert.match(enRoute, /forHTTPHeaderField: "X-AAE-Trip-Token"/);
  assert.match(enRoute, /Site\.base\.absoluteString \+ "\/api\/booking\/en-route-location"/);
  assert.doesNotMatch(enRoute, /EaserAPI|APIClient|\.call\(|"Authorization"/, 'a background post can neither refresh nor end the sign-in');
  for (const key of ['action', 'lat', 'lng', 'accuracy', 'fixAgeSeconds', 'etaSeconds', 'client']) assert.ok(enRoute.includes(`"${key}"`), `point sends ${key}`);
  const parse = read('api/_en-route-location.js');
  for (const key of ['lat', 'lng', 'accuracy', 'fixAgeSeconds', 'etaSeconds']) assert.match(parse, new RegExp(`body\\??\\.${key}\\b`), `the server reads ${key}`);
  for (const key of ['sharing', 'stored', 'endsAt', 'reason', 'token', 'rules', 'destination']) {
    assert.ok(enRoute.includes(`"${key}"`), `the app reads ${key}`);
    assert.match(endpoint, new RegExp(`\\b${key}\\b[,:]`), `the server sends ${key}`);
  }
  assert.match(enRoute, /case 401, 403, 404, 410:/, 'a share the server ended stops on the phone');
  assert.match(enRoute, /guard \(reply\?\["stored"\] as\? Bool\) == true else \{ return \}[\s\S]{0,200}state = \.sharing\(id\)/, '"Sharing" only after the server stored a point (Article 16)');
  assert.equal((enRoute.match(/state = \.sharing\(/g) || []).length, 1);
  assert.match(enRoute, /MKDirections\(request: request\)\.calculateETA\(\)/);
  assert.match(enRoute, /transportType = \.automobile/);

  // The preference and its endpoint.
  const prefs = read('api/assembler/en-route-sharing.js');
  for (const key of ['available', 'choice', 'maxMinutes']) {
    assert.ok(swift['EaserModels.swift'].includes(`"${key}"`), `the app reads ${key}`);
    assert.match(prefs, new RegExp(`\\b${key}[,:]`), `the setting endpoint sends ${key}`);
  }
  assert.match(store, /"\/api\/assembler\/en-route-sharing", body: \["enabled": on, "client": "ios"\]/);
  assert.match(prefs, /req\.body\?\.enabled/);
  for (const reason of ['time_limit', 'off', 'unavailable', 'not_consented']) assert.ok(endpoint.includes(`'${reason}'`), `the server can answer ${reason}`);

  // Starts only from a tap: Start travel, the sheet or Account, and the row's own button.
  assert.match(body(store, 'func startTravel('),
    /let choice = enRouteChoice\(for: job\)\s*if choice == \.on \{ enRoute\.arm\(for: job\) \}\s*let moved = await perform[\s\S]*?"stage": "en_route"[\s\S]*?guard moved else \{\s*enRoute\.disarm\(job\.id\)[\s\S]*?if choice == \.on \{ await startEnRouteShare\(job\) \}/,
    'the session is made at the tap; the share opens only once the server saved On the way');
  const starts = [...all.matchAll(/(?<!func )startEnRouteShare\(/g)].map(m => [...all.slice(0, m.index).matchAll(/(?:func|struct) (\w+)/g)].pop()[1]);
  assert.deepEqual(starts.sort(), ['EnRouteSharingRow', 'setEnRouteSharing', 'startTravel'], 'no refresh, relaunch or notification starts a share');
  assert.equal((all.match(/enRoute\.begin\(/g) || []).length, 1, 'the share opens in one place');
  assert.match(body(store, 'func arrived('), /let moved = await perform[\s\S]*?\n\s*if moved \{ enRoute\.end\(\.arrived\) \}/, 'check-in ends it once the server has the arrival');
  assert.match(store, /func signOut\(\) async \{\s*\/\/[^\n]*\n\s*await enRoute\.stopAndClear\(\.signedOut\)\s*await unregisterPush\(\)/, 'sign-out ends the share while still signed in');
  assert.match(body(store, 'private func endSession('), /enRoute\.end\(\.signedOut, tellServer: true\)/, 'an expired session ends it too');
  assert.equal((store.match(/enRoute\.reconcile\(with: value\.bookings\)/g) || []).length, 2, 'every fresh job list checks the share');
  assert.doesNotMatch(body(store, 'private func restoreSnapshot()'), /enRoute/, 'never the saved list from the last launch');
  assert.match(body(swift['AppDelegate.swift'], 'func application(_ application: UIApplication, didFinishLaunchingWithOptions'), /EnRouteSharer\.shared\.resumeAfterRelaunch\(\)\s*return true/);
  assert.match(body(enRoute, 'func reconcile('), /Self\.pastOnTheWay\.contains/);
  assert.doesNotMatch(enRoute, /pastOnTheWay: Set<String> = \[[^\]]*"confirmed"/, 'a list still reading confirmed never ends a share (assets/js/en-route-share.js)');

  // On screen: one consent sheet, one Account switch read from the server, one Stop button.
  once(/EnRouteSharingSheet\(job: job\)/g, 'the consent sheet');
  once(/Label\("Share location on the way"/g, 'the Account setting');
  assert.match(swift['EaserViews.swift'], /Toggle\(isOn: Binding\(\s*get: \{ preference\.choice == \.on \},\s*set: \{ on in\s*if on \{ askingEnRouteConsent = true \} else \{ Task \{ await store\.setEnRouteSharing\(false\) \} \}\s*\}/,
    'the switch shows the saved choice, never the tap; on shows the consent sheet, never a yes by itself');
  once(/\.sheet\(isPresented: \$askingEnRouteConsent\) \{ EnRouteSharingSheet\(job: nil\)\.environmentObject\(store\) \}/g, 'the Account consent sheet');
  assert.match(swift['EaserViews.swift'], /private struct EnRouteSharingSheet: View \{\s*let job: EaserJob\?/);
  // The choice read is this app's own: a yes given on the website is asked again here.
  assert.equal((store.match(/"\/api\/assembler\/en-route-sharing\?client=ios", as: EnRouteSharingPreference\.self/g) || []).length, 2, 'every read of the choice names the iPhone app');
  assert.doesNotMatch(store, /"\/api\/assembler\/en-route-sharing", as:/, 'never a read without the client');
  assert.match(prefs, /const asked = Array\.isArray\(req\.query\?\.client\)/, 'the server reads the client');
  // Stop sharing says stopped only once the server confirms; otherwise the row says it did not stop.
  assert.match(body(enRoute, 'private func confirmStop(token: String, attempts: Int) async -> Bool'),
    /for attempt in 0\.\.<max\(1, attempts\) \{[\s\S]*?let \(status, _\) = await post\(\["action": "stop"\], token: token\)\s*if \(200\.\.\.299\)\.contains\(status\) \|\| \[401, 403, 404, 410\]\.contains\(status\) \{ return true \}/);
  assert.match(body(enRoute, 'func stopAndClear('), /guard let token else \{ return false \}\s*return await confirmStop\(token: token,/);
  assert.doesNotMatch(enRoute, /_ = await (self\.)?post\(\["action": "stop"\]/, 'no stop is sent once and forgotten');
  const stopTap = body(store, 'func stopEnRouteSharing() async');
  assert.match(stopTap, /var stopped = await enRoute\.stopAndClear\(\.stoppedByEaser\)\s*if !stopped, let id \{ stopped = await stopShareSignedIn\(id\) \}\s*if stopped \{[\s\S]*?"Location sharing stopped\."[\s\S]*?\} else \{\s*enRouteStopPending = id\s*banner = Banner\(text: "Location sharing did not stop\. Try again\.", kind: \.problem\)/,
    '"stopped" only on the server\'s answer');
  assert.match(body(store, 'private func stopShareSignedIn('), /"\/api\/booking\/en-route-location", body: \["action": "stop", "bookingId": id\]/);
  assert.match(body(store, 'private func settleStopPending('), /value\.activeShareBookingID != pending/, 'a stop the phone could not confirm settles on the server\'s answer');
  assert.ok(swift['EaserModels.swift'].includes('"activeShare"') && swift['EaserModels.swift'].includes('"bookingId"'), 'the app reads the share the server still counts');
  // Open on the server with no point yet: Stop sharing is there already.
  assert.match(store, /case \.starting\(let id\) where id == job\.id: return enRoute\.isSharing\(job\.id\) \? \.startedNoPoint : \.starting/);
  assert.match(store, /if enRouteStopPending == job\.id \{ return \.stopFailed \}/);
  const row = body(swift['EaserViews.swift'], 'private struct EnRouteSharingRow: View');
  for (const kind of ['sharing', 'startedNoPoint', 'stopFailed']) {
    assert.match(row, new RegExp(`case \\.${kind}:[\\s\\S]*?stopButton\\n\\s*case `), `${kind} offers Stop sharing`);
  }
  assert.match(swift['EaserViews.swift'], /if let preference = store\.enRouteSharing, preference\.available \{/, 'nothing new shows while the server has it off');
  once(/accessibilityLabel\("Stop sharing your location"\)/g, 'Stop sharing');
  assert.match(swift['EaserViews.swift'], /if enRoute\.state == \.sharing\(job\.id\) \{\s*Label\("Sharing your location"/, 'the Today card shows a running share');
  assert.match(swift['EaserViews.swift'], /if await store\.startTravel\(job\) \{ askingLocation = true \}/, 'asked once, after Start travel, while undecided');
  assert.match(swift['EaserViews.swift'], /if phase == \.active \{ store\.enRoute\.recheckPermission\(\) \}/);
}

// ── 8. The website is untouched by the app build ─────────────────────────────
assert.equal(JSON.parse(read('mobile/capacitor.config.json')).server.url, 'https://www.assembleatease.com/app', 'Android keeps its existing shell; iOS no longer reads this');

// ── 9. App Store screenshots (owner, 2026-11-21; v3 2026-12-03) ──────────────
// A simulator-only copy built from the same sources; App.xcodeproj stays the one
// that ships. Its requests are answered by sample jobs (SCREENSHOT_FIXTURES), so
// the screens are captured with no account, no password and no live data.
{
  const lf = (f) => read(f).replace(/\r\n/g, '\n');
  const shotsSpec = lf('mobile/ios/App/screenshots.yml');
  assert.match(shotsSpec, /sources:\s*\n\s*- path: App\n[\s\S]*- path: \.\.\/Shared/, 'built from the release sources');
  assert.match(shotsSpec, /PRODUCT_BUNDLE_IDENTIFIER: com\.assembleatease\.easer\n/);
  assert.equal((shotsSpec.match(/CODE_SIGNING_ALLOWED: NO/g) || []).length, 2, 'never signed');
  assert.match(shotsSpec, /EaserScreenshots:[\s\S]*EaserShotsUITests/);
  assert.match(shotsSpec, /- path: Screenshots\n/, 'the sample answers are compiled into the screenshot build');
  assert.match(shotsSpec, /SWIFT_ACTIVE_COMPILATION_CONDITIONS: "\$\(inherited\) SCREENSHOT_FIXTURES"/);
  const pbx = read('mobile/ios/App/App.xcodeproj/project.pbxproj');
  assert.ok(!/UITests|EaserShots|EaserStoreScreenshots|ScreenshotFixture|screenshot-fixtures|SCREENSHOT_FIXTURES/.test(pbx), 'the shipping project has no screenshot code or sample data');
  assert.ok(!/SCREENSHOT_FIXTURES|App\/Screenshots/.test(lf('mobile/ios/Customer/project.yml')), 'nor does the customer app');
  assert.match(read('.gitignore'), /mobile\/ios\/App\/EaserShots\.xcodeproj\//, 'the generated project is not committed');
  // The shared client answers from samples only inside #if SCREENSHOT_FIXTURES.
  const client = lf('mobile/ios/Shared/APIClient.swift');
  assert.ok(!/ScreenshotFixture/.test(client.replace(/#if SCREENSHOT_FIXTURES\n[\s\S]*?#(?:else|endif)/g, '')), 'sample answers exist only in the screenshot build');
  assert.match(client, /#if SCREENSHOT_FIXTURES\n\s*session = ScreenshotFixtures\.session\n\s*#else\n\s*SessionVault\.clearIfFreshInstall\(\)\n\s*session = SessionVault\.load\(\)\n\s*#endif/, 'the shipping apps still load the saved session');
  assert.match(lf('mobile/ios/App/Screenshots/ScreenshotFixtures.swift'), /^#if SCREENSHOT_FIXTURES\n[\s\S]*\n#endif\n?$/, 'the whole fixture file is behind the flag');

  // The samples are true to the platform: every route is a request the app makes,
  // every price is the catalog's, every pay figure the Easer's share after the fee,
  // and the payout words, travel distances and referral terms are the server's.
  const fixtures = JSON.parse(lf('mobile/ios/App/Screenshots/screenshot-fixtures.json')).routes;
  const appSource = Object.values(swift).join('\n');
  for (const route of Object.keys(fixtures)) {
    assert.ok(appSource.includes(route.replace(/^\/rest\/v1\//, 'rest/v1/')), `${route}: a request the app makes`);
  }
  const { getBookingCatalog } = await import('../api/_pricing.js');
  const { getPlatformFeePct, TRAVEL_RADIUS_MILES } = await import('../api/_source-of-truth.js');
  const { summarizeEaserEarnings } = await import('../api/assembler/_earnings.js');
  const { serviceNames, WEEKDAYS } = await import('../api/_easer-work-preferences.js');
  const { EASER_REFERRAL_POLICY, referralLink } = await import('../api/_easer-referrals.js');
  const prices = new Map(Object.values(getBookingCatalog().subcategories).flat().flatMap((group) => group.items || []).map((item) => [item.name, item.price]));
  const easerShare = (100 - getPlatformFeePct(false)) / 100;
  const sampleJobs = fixtures['/api/booking/my-assignments'].bookings;
  const payByJob = new Map();
  for (const job of sampleJobs) {
    const subtotal = job._booking_items.flatMap((group) => group.items).reduce((sum, item) => {
      assert.ok(prices.has(item.name), `${job.id}: "${item.name}" is a catalog item`);
      return sum + prices.get(item.name) * item.quantity;
    }, 0);
    assert.equal(job._pay_estimate_lo, Math.round(subtotal * 100 * easerShare), `${job.id}: pay is the catalog price less the platform fee`);
    payByJob.set(job.id, job._pay_estimate_lo);
  }
  const ledger = fixtures['/api/assembler/earnings'];
  const earningsJs = read('api/assembler/_earnings.js');
  for (const earning of ledger.earnings) {
    assert.equal(earning.amount_cents, payByJob.get(earning.booking_id), `${earning.booking_id}: earned what the job paid`);
    assert.ok(earningsJs.includes(`statusLabel = '${earning.payout.status_label}'`), `${earning.booking_id}: "${earning.payout.status_label}" is the server's payout word`);
  }
  const summary = summarizeEaserEarnings(ledger.earnings);
  for (const key of ['completed_jobs', 'total_earned_cents', 'paid_cents', 'awaiting_payout_cents', 'on_hold_cents']) {
    assert.equal(ledger.summary[key], summary[key], `earnings summary ${key} adds up the way the server adds it`);
  }
  const prefs = fixtures['/api/assembler/work-preferences'];
  assert.deepEqual(prefs.allServices, serviceNames(), 'the services are the catalog\'s');
  assert.deepEqual(prefs.weekdays, [...WEEKDAYS]);
  assert.deepEqual(prefs.travelArea.options, [...TRAVEL_RADIUS_MILES.options], 'the travel distances are the ones dispatch offers');
  const referral = fixtures['/api/assembler/referral'];
  assert.deepEqual(referral.terms, { rewardCents: EASER_REFERRAL_POLICY.rewardCents, qualifyingJobs: EASER_REFERRAL_POLICY.qualifyingJobs, windowDays: EASER_REFERRAL_POLICY.windowDays }, 'the referral terms are the policy');
  assert.equal(referral.link, referralLink(referral.code), 'the referral link is built the way the server builds it');

  const shots = lf('mobile/ios/App/UITests/EaserStoreScreenshots.swift');
  const spec = JSON.parse(lf('mobile/ios/App/UITests/store-captions.json'));
  const saved = [...shots.matchAll(/save\("([^"]+)"\)/g)].map((m) => m[1]);
  assertFrameSpec(spec, saved);
  assertPhotos(spec, { extension: /\.jpg$/, noCameraData: true });
  assert.ok(!/typeText\(|EASER_DEMO_|secureTextFields/.test(shots), 'the test signs in to no account and types nothing');
  const es = JSON.parse(read('mobile/ios/Localization/es.json')).strings;
  for (const [, en, spanish] of shots.matchAll(/^\s*"([^"]+)": "([^"]+)",$/gm)) {
    assert.equal(spanish, es[en], `the screenshot test taps "${en}" as the app shows it in Spanish`);
  }
  // Recruiting words match what the platform pays.
  const refer = spec.frames.refer;
  const dollars = `$${EASER_REFERRAL_POLICY.rewardCents / 100}`;
  for (const lang of ['en', 'es']) {
    assert.ok(refer[lang].headline.includes(dollars), `${lang}: the referral amount is ${dollars}`);
    assert.ok(refer[lang].subline.includes(String(EASER_REFERRAL_POLICY.qualifyingJobs)), `${lang}: after ${EASER_REFERRAL_POLICY.qualifyingJobs} paid jobs`);
  }
  for (const [name, frame] of Object.entries(spec.frames)) {
    for (const lang of ['en', 'es']) {
      const words = frameWords(frame, lang).join(' ');
      assert.ok(!/employee|empleado|salary|salario|guaranteed|garantizad|hourly|por hora/i.test(words), `${name} ${lang}: independent-contractor wording, no promised pay`);
    }
  }
  const codemagicYaml = read('codemagic.yaml');
  const workflow = codemagicYaml.slice(codemagicYaml.indexOf('  easer-screenshots:'));
  assert.match(workflow, /xcodegen generate --spec screenshots\.yml/);
  assert.ok(!/EASER_DEMO_|easer_screenshots/.test(workflow.slice(0, workflow.indexOf('artifacts:'))), 'the workflow needs no account');
  assert.match(workflow, /app-store-frames\.py [^\n]*--captions mobile\/ios\/App\/UITests\/store-captions\.json/);
  assert.ok(!/build-ipa|app_store_connect|publishing:/.test(workflow.slice(0, workflow.indexOf('artifacts:'))), 'nothing is signed or sent to Apple');
}

console.log('PASS easer native app: native Easer-only screens, every endpoint and field matches the server, server decides availability and pay, photo limits shared, Keychain session with refresh, push registered and removed, closure in-app.');

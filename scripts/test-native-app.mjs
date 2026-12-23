#!/usr/bin/env node
// Easer app (App Store / Google Play), 2026-09-30. Owner: "get it ready for app
// version without breaking web". This holds both halves shut:
//   - on the website nothing app-specific runs, and push behaves exactly as before
//   - in the app, native push is sent correctly and dead devices are cleaned up

import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { sendNativePushToUser, buildFcmMessage, loadFirebaseServiceAccount, buildServiceAccountJwt } from '../api/_native-push.js';
import { EN_ROUTE_CLIENT_RULES, EN_ROUTE_SHARE_MAX_MS } from '../api/_en-route-location.js';

const read = (f) => readFileSync(f, 'utf8').replace(/\r\n/g, '\n');

// ── 1. Website: the app bridge does nothing without Capacitor ────────────────
{
  let fetched = 0;
  const sandbox = { window: {}, document: { readyState: 'complete', addEventListener() {} }, fetch: () => { fetched++; return Promise.resolve({ ok: true }); }, sessionStorage: { getItem() { return null; }, setItem() {}, removeItem() {} } };
  sandbox.window.fetch = sandbox.fetch;
  vm.runInNewContext(read('assets/js/native-app.js'), sandbox);
  assert.equal(fetched, 0, 'on the website the app bridge makes no request');
}
{
  let fetched = 0;
  const sandbox = { window: { Capacitor: { isNativePlatform: () => false } }, document: { readyState: 'complete', addEventListener() {} }, fetch: () => { fetched++; } };
  vm.runInNewContext(read('assets/js/native-app.js'), sandbox);
  assert.equal(fetched, 0, 'Capacitor present but not native (web build) does nothing either');
}

// In the app, the Easer application (it takes a card payment) opens in Safari.
function nativeSandbox(path) {
  const opened = [];
  const listeners = {};
  let wentBack = 0;
  let replaced = null;
  const sandbox = {
    URL,
    window: {
      location: { href: 'https://www.assembleatease.com' + path, origin: 'https://www.assembleatease.com', replace(path) { replaced = path; } },
      history: { length: 2, back() { wentBack++; } },
      Capacitor: { isNativePlatform: () => true, getPlatform: () => 'ios', Plugins: { AppLauncher: { openUrl: (o) => { opened.push(o.url); return Promise.resolve(); } } } },
    },
    document: { readyState: 'complete', addEventListener(type, fn) { listeners[type] = fn; } },
    fetch: () => Promise.resolve({ ok: true }),
  };
  vm.runInNewContext(read('assets/js/native-app.js'), sandbox);
  return { opened, listeners, wentBack: () => wentBack, replaced: () => replaced };
}
{
  const s = nativeSandbox('/assembler/apply');
  assert.deepEqual(s.opened, ['https://www.assembleatease.com/assembler/apply'], 'landing on the application inside the app opens it in Safari');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(s.replaced(), '/app', 'successful browser handoff returns to the shared app home');
}
{
  const s = nativeSandbox('/auth/login');
  assert.equal(s.opened.length, 0, 'other pages stay in the app');
  let prevented = false;
  s.listeners.click({ target: { closest: () => ({ href: 'https://www.assembleatease.com/assembler/apply' }) }, preventDefault() { prevented = true; } });
  assert.equal(prevented, true, 'tapping "Apply to join" in the app does not open the form in the app');
  assert.deepEqual(s.opened, ['https://www.assembleatease.com/assembler/apply']);
  let otherPrevented = false;
  s.listeners.click({ target: { closest: () => ({ href: 'https://www.assembleatease.com/assembler/my-assignments' }) }, preventDefault() { otherPrevented = true; } });
  assert.equal(otherPrevented, false, 'ordinary Easer links are untouched');
}
for (const page of ['auth/login.html', 'assembler/apply.html']) {
  assert.match(read(page), /assets\/js\/native-app\.js\?v=[^"]+" defer/, `${page} loads the app bridge so the Safari rule applies there`);
}
assert.ok(JSON.parse(read('mobile/package.json')).dependencies['@capacitor/app-launcher'], 'the Safari launcher plugin ships in the app');
assert.match(read('mobile/ios/App/CapApp-SPM/Package.swift'), /CapacitorAppLauncher/);
assert.match(read('mobile/android/capacitor.settings.gradle'), /capacitor-app-launcher/);

// App Store review basics
assert.match(read('mobile/ios/App/App/Info.plist'), /<key>ITSAppUsesNonExemptEncryption<\/key>\s*<false\/>/, 'standard HTTPS only: no export-compliance question on every build');
assert.doesNotMatch(read('mobile/ios/App/App.xcodeproj/project.pbxproj'), /TARGETED_DEVICE_FAMILY = "1,2"/, 'iPhone only: no iPad screenshots or iPad review');

// Web-only flows are gated only by the native check
const app = read('assets/js/app.js');
assert.match(app, /window\.AAE_isNativeApp = function/);
assert.match(app, /if \(window\.AAE_isNativeApp && window\.AAE_isNativeApp\(\)\) return;/, 'install button / service worker skipped only in the app');
assert.match(read('assembler/index.html'), /if\(window\.Capacitor&&typeof window\.Capacitor\.isNativePlatform==='function'&&window\.Capacitor\.isNativePlatform\(\)\) return;/, 'web push prompt skipped only in the app');
for (const page of ['assembler/index.html', 'assembler/my-assignments.html', 'assembler/profile.html', 'assembler/payouts.html']) {
  assert.match(read(page), /assets\/js\/native-app\.js\?v=[^"]+" defer/, `${page} loads the app bridge deferred`);
}

// The app project never ships with the website
const vercelIgnore = read('.vercelignore');
assert.match(vercelIgnore, /^mobile\/$/m);
assert.match(vercelIgnore, /^codemagic\.yaml$/m);

// ── 2. Push: web result unchanged when there is no app to reach ──────────────
const push = read('api/_push.js');
assert.match(push, /if \(native\.skipped\) return \{ \.\.\.web, native: \{ skipped: true, reason: native\.reason \|\| null/, 'no app configured or installed means the web push result, unchanged, plus the app\'s reason (never hidden)');
{
  const r = await sendNativePushToUser({}, 'u1', { title: 'x' }, {}, { env: {} });
  assert.equal(r.skipped, true);
  assert.equal(r.reason, 'native_push_not_configured');
}

// ── 3. Native push behaviour with a configured Firebase project ─────────────
const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const account = { client_email: 'svc@proj.iam.gserviceaccount.com', private_key: privateKey, project_id: 'aae-proj' };
const env = { FIREBASE_SERVICE_ACCOUNT: Buffer.from(JSON.stringify(account)).toString('base64') };
assert.equal(loadFirebaseServiceAccount(env).project_id, 'aae-proj', 'base64 service account accepted');
assert.equal(loadFirebaseServiceAccount({ FIREBASE_SERVICE_ACCOUNT: JSON.stringify(account) }).project_id, 'aae-proj', 'raw JSON accepted');
assert.equal(buildServiceAccountJwt(account).split('.').length, 3);

const msg = buildFcmMessage('tok', { title: 'New job', body: 'Desk assembly', url: '/assembler/my-assignments?job=b1', jobId: 'b1' });
assert.equal(msg.message.token, 'tok');
assert.equal(msg.message.data.url, '/assembler/my-assignments?job=b1', 'tapping opens the job');
assert.equal(typeof msg.message.data.jobId, 'string', 'FCM data values are strings');
assert.equal(msg.message.android.notification.channel_id, 'jobs');

function fakeDb(tokens) {
  const deleted = [];
  return {
    deleted,
    from() {
      return {
        select() { return this; },
        eq() { return Promise.resolve({ data: tokens, error: null }); },
        delete() { return { in: (_c, vals) => { deleted.push(...vals); return Promise.resolve({ error: null }); } }; },
      };
    },
  };
}
{
  const db = fakeDb([{ token: 'good', platform: 'ios' }, { token: 'gone', platform: 'android' }, { token: 'badpayload', platform: 'ios' }]);
  const fetchImpl = async (url, opts) => {
    if (url.includes('oauth2')) return { ok: true, json: async () => ({ access_token: 'at', expires_in: 3600 }) };
    const token = JSON.parse(opts.body).message.token;
    if (token === 'gone') return { ok: false, status: 404, json: async () => ({ error: { status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] } }) };
    if (token === 'badpayload') return { ok: false, status: 400, json: async () => ({ error: { status: 'INVALID_ARGUMENT' } }) };
    return { ok: true, json: async () => ({ name: 'm1' }) };
  };
  const r = await sendNativePushToUser(db, 'u1', { title: 'New job', body: 'b' }, { bookingId: 'b1', notificationType: 'dispatch_offer' }, { env, fetchImpl });
  assert.equal(r.sent, 1);
  assert.equal(r.failed, 2);
  assert.deepEqual(db.deleted, ['gone'], 'only a device FCM says is gone is removed, never one that hit our own payload error');
  assert.equal(r.logRows.length, 3, 'every attempt is logged for the owner');
  assert.ok(r.logRows.every((row) => row.channel === 'push' && row.booking_id === 'b1'));
}
{
  const missingTableDb = { from() { return { select() { return this; }, eq() { return Promise.resolve({ data: null, error: { code: 'PGRST205', message: "Could not find the table 'public.native_push_tokens'" } }); } }; } };
  const r = await sendNativePushToUser(missingTableDb, 'u1', { title: 'x' }, {}, { env, fetchImpl: async () => { throw new Error('should not be called'); } });
  assert.equal(r.skipped, true, 'before migration 103 runs, native push is simply skipped');
  assert.equal(r.reason, 'native_push_table_missing');
}

// ── 4. Registration endpoint and app project essentials ─────────────────────
const reg = read('api/assembler/native-push-register.js');
assert.match(reg, /authenticateBearerUser\(req\)/, 'only a signed-in Easer can register a device');
assert.match(reg, /profile\.role !== 'assembler'/);
assert.match(reg, /onConflict: 'token'/, 'a phone used by a new Easer moves to them');
assert.match(reg, /\.eq\('token', token\)\.eq\('user_id', authed\.user\.id\)/, 'sign-out only removes your own device');

const cap = JSON.parse(read('mobile/capacitor.config.json'));
assert.equal(cap.appId, 'com.assembleatease.easer');
assert.equal(cap.server.url, 'https://www.assembleatease.com/app', 'the Android shell starts at the shared entry; the iOS app is native and does not read this');
assert.equal(cap.server.errorPath, 'offline.html');
assert.ok(existsSync('mobile/www/offline.html'));
const plist = read('mobile/ios/App/App/Info.plist');
assert.match(plist, /NSCameraUsageDescription/, 'Apple requires a reason before the camera opens for job photos');
assert.match(plist, /NSLocationWhenInUseUsageDescription/, 'check-in, and sharing on the way when the Easer chooses it, ask for location; iOS blocks it and Apple rejects the app without a stated reason');
assert.match(read('mobile/android/app/src/main/AndroidManifest.xml'), /ACCESS_FINE_LOCATION/, 'Android check-in location needs the permission declared');
assert.match(plist, /<string>remote-notification<\/string>/);
assert.match(read('mobile/ios/App/App/App.entitlements'), /aps-environment/);
assert.match(read('mobile/ios/App/App.xcodeproj/project.pbxproj'), /GoogleService-Info\.plist in Resources/, 'Firebase config is bundled into the iOS app');
// iOS is the native Easer app: Firebase is used directly, not through the web bridge
// (scripts/test-easer-native-app.mjs holds the rest). Android keeps the Capacitor plugin.
assert.match(read('mobile/ios/App/App/AppDelegate.swift'), /Messaging\.messaging\(\)\.apnsToken = deviceToken/);
assert.match(read('mobile/android/app/src/main/AndroidManifest.xml'), /default_notification_icon/);
// Builds upload for internal TestFlight testing; external beta review is a separate, later decision.
assert.match(read('codemagic.yaml'), /auth: integration[\s\S]{0,400}?submit_to_testflight: false/);
assert.doesNotMatch(read('codemagic.yaml'), /submit_to_testflight: true/);

// ── 5. Android: location on the way (EnRouteSharePlugin + EnRouteShareService) ──
// Owner, 2026-12-22: optional, from On My Way until Arrived. The Java is only
// compiled by Codemagic, so these checks hold its shape here.
{
  const JAVA = 'mobile/android/app/src/main/java/com/assembleatease/easer/';
  const manifest = read('mobile/android/app/src/main/AndroidManifest.xml');
  const service = read(JAVA + 'EnRouteShareService.java');
  const plugin = read(JAVA + 'EnRouteSharePlugin.java');
  const main = read(JAVA + 'MainActivity.java');
  const share = read('assets/js/en-route-share.js');
  const strip = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const code = { service: strip(service), plugin: strip(plugin) };
  const methodBody = (src, signature) => {
    const at = src.indexOf(signature);
    assert.ok(at >= 0, `${signature} is still there`);
    const open = src.indexOf('{', at);
    let depth = 0;
    for (let i = open; i < src.length; i += 1) {
      if (src[i] === '{') depth += 1;
      if (src[i] === '}' && --depth === 0) return src.slice(open + 1, i);
    }
    throw new Error(`unbalanced ${signature}`);
  };

  // Manifest: a location foreground service the system can never start on its own.
  const serviceTag = (manifest.match(/<service\b[^>]*android:name="\.EnRouteShareService"[^>]*\/>/) || [])[0];
  assert.ok(serviceTag, 'the manifest declares EnRouteShareService');
  assert.match(serviceTag, /android:exported="false"/, 'no other app can start or stop the service');
  assert.match(serviceTag, /android:foregroundServiceType="location"/, 'a location foreground service (Android 14 needs the type)');
  for (const permission of ['FOREGROUND_SERVICE', 'FOREGROUND_SERVICE_LOCATION', 'POST_NOTIFICATIONS', 'ACCESS_FINE_LOCATION']) {
    assert.match(manifest, new RegExp(`<uses-permission android:name="android\\.permission\\.${permission}" />`), `${permission} is declared`);
  }
  assert.doesNotMatch(manifest.replace(/<!--[\s\S]*?-->/g, ''), /ACCESS_BACKGROUND_LOCATION|RECEIVE_BOOT_COMPLETED/, 'never background location, never started at boot');
  assert.doesNotMatch(code.plugin + code.service, /ACCESS_BACKGROUND_LOCATION|BOOT_COMPLETED/, 'and the Java never asks for either');
  assert.equal(cap.android?.useLegacyBridge, undefined, 'no useLegacyBridge: it would expose the bridge to every frame, Stripe included');
  assert.doesNotMatch(read('mobile/capacitor.config.json'), /useLegacyBridge/);

  // The plugin is registered before the bridge starts.
  const onCreate = methodBody(main, 'public void onCreate(Bundle savedInstanceState)');
  assert.ok(onCreate.indexOf('registerPlugin(EnRouteSharePlugin.class);') >= 0, 'MainActivity registers EnRouteSharePlugin');
  assert.ok(onCreate.indexOf('registerPlugin(EnRouteSharePlugin.class);') < onCreate.indexOf('super.onCreate(savedInstanceState);'), 'before super.onCreate, or the bridge never sees it');
  assert.match(plugin, /@CapacitorPlugin\(\s*name = "EnRouteShare",/, 'the name en-route-share.js looks for');
  assert.match(share, /isPluginAvailable\('EnRouteShare'\)/);

  // One pinned URL: the page's, the plugin's and the service's are the same, and https.
  const jsUrl = (share.match(/var NATIVE_POST_URL = '([^']+)';/) || [])[1];
  const javaUrl = (plugin.match(/static final String POST_URL = "([^"]+)";/) || [])[1];
  assert.equal(javaUrl, 'https://www.assembleatease.com/api/booking/en-route-location', 'the plugin pins the https URL');
  assert.equal(jsUrl, javaUrl, 'the page sends the URL the plugin accepts');
  assert.match(methodBody(code.plugin, 'private Intent startIntent(PluginCall call)'), /if \(!POST_URL\.equals\(postUrl\)\) return null;/, 'the plugin refuses any other URL');
  assert.match(methodBody(code.service, 'private static Trip tripFrom(Intent intent)'), /if \(!EnRouteSharePlugin\.POST_URL\.equals\(postUrl\)\) return null;/, 'and so does the service');

  // The 2-hour ceiling is the server's EN_ROUTE_SHARE_MAX_MS, never a second number.
  const ceiling = (plugin.match(/static final long MAX_SHARE_MS = ([0-9L *]+);/) || [])[1];
  assert.ok(ceiling, 'the plugin ceiling is a literal this test can read');
  assert.equal(Function(`return ${ceiling.replace(/L/g, '')}`)(), EN_ROUTE_SHARE_MAX_MS, 'the plugin ceiling equals the server\'s time limit');
  assert.match(methodBody(code.plugin, 'private Intent startIntent(PluginCall call)'), /Math\.min\(expiresAt, \(double\) \(now \+ MAX_SHARE_MS \+ CLOCK_SLACK_MS\)\)/, 'a later expiresAt is cut back to it');

  // Every option the page sends is read by the plugin; every status field and
  // refusal the page reads is produced by it.
  const nativeStart = share.slice(share.indexOf('native.start({'), share.indexOf('});', share.indexOf('native.start({')));
  const sent = [...nativeStart.matchAll(/^\s+(\w+):/gm)].map((m) => m[1]);
  assert.ok(sent.length >= 13, 'the start options were read');
  for (const key of sent) {
    assert.ok(code.plugin.includes(`call.getString("${key}")`) || code.plugin.includes(`number(call, "${key}")`), `the plugin reads ${key}`);
  }
  for (const key of ['active', 'bookingId', 'expiresAt', 'lastStoredAt', 'lastHttpStatus', 'endReason']) {
    assert.match(methodBody(code.plugin, 'public void status(PluginCall call)'), new RegExp(`result\\.put\\("${key}"`), `status() reports ${key}`);
  }
  for (const reason of ['PERMISSION_DENIED', 'PRECISE_DENIED', 'NOTIFICATIONS_OFF', 'LOCATION_OFF']) {
    assert.match(share, new RegExp(`code === '${reason}'`), `the page has a line for ${reason}`);
    assert.match(code.plugin, new RegExp(`"${reason}"\\);`), `the plugin refuses with ${reason}`);
  }
  assert.match(code.plugin, /"INVALID_OPTIONS"\);/);

  // The location permission is asked for only with the Easer's tap, and fine location is required.
  assert.match(plugin, /@Permission\(alias = "location", strings = \{ Manifest\.permission\.ACCESS_COARSE_LOCATION, Manifest\.permission\.ACCESS_FINE_LOCATION \}\)/);
  assert.match(methodBody(code.plugin, 'public void start(PluginCall call)'), /requestPermissionForAlias\(LOCATION, call, "afterLocationPermission"\);/);
  assert.match(code.plugin, /@PermissionCallback\s+private void afterLocationPermission\(PluginCall call\)/, 'the callback the request names exists');
  const LAUNCH = 'private void launch(PluginCall call, boolean askedForNotifications)';
  assert.match(methodBody(code.plugin, LAUNCH), /LocationManagerCompat\.isLocationEnabled/, 'location services off is its own refusal');
  // Approximate location only is its own refusal, so the page can say "precise".
  const afterLocation = methodBody(code.plugin, 'private void afterLocationPermission(PluginCall call)');
  assert.match(afterLocation, /if \(approximateOnly\(getContext\(\)\)\) \{\s*call\.reject\([^;]*"PRECISE_DENIED"\);\s*\} else \{\s*call\.reject\([^;]*"PERMISSION_DENIED"\);/, 'approximate only reads as PRECISE_DENIED');
  assert.match(methodBody(code.plugin, 'private static boolean approximateOnly(Context context)'), /ACCESS_COARSE_LOCATION\) == PackageManager\.PERMISSION_GRANTED\s*&& ContextCompat\.checkSelfPermission\(context, Manifest\.permission\.ACCESS_FINE_LOCATION\) != PackageManager\.PERMISSION_GRANTED/);
  // The sharing notification must be able to show before the service starts:
  // it is how the Easer sees sharing and stops it.
  assert.match(plugin, /@Permission\(alias = "notifications", strings = \{ Manifest\.permission\.POST_NOTIFICATIONS \}\)/);
  const launch = methodBody(code.plugin, LAUNCH);
  assert.ok(launch.indexOf('notificationsOn(context)') > 0 && launch.indexOf('notificationsOn(context)') < launch.indexOf('ContextCompat.startForegroundService('), 'notifications are checked before the service starts');
  assert.match(launch, /requestPermissionForAlias\(NOTIFICATIONS, call, "afterNotificationPermission"\);/, 'Android 13 and later ask once');
  assert.match(launch, /if \(!askedForNotifications && Build\.VERSION\.SDK_INT >= Build\.VERSION_CODES\.TIRAMISU/, 'and never twice');
  assert.match(code.plugin, /@PermissionCallback\s+private void afterNotificationPermission\(PluginCall call\) \{\s*if \(call == null\) return;\s*launch\(call, true\);/);
  assert.match(methodBody(code.plugin, 'static boolean notificationsOn(Context context)'), /areNotificationsEnabled\(\)[\s\S]*getNotificationChannelCompat\(EnRouteShareService\.CHANNEL_ID\)[\s\S]*IMPORTANCE_NONE/, 'the app and the sharing channel');

  // Started as a location foreground service, never restarted by the system.
  assert.match(code.service, /ServiceCompat\.startForeground\(this, NOTIFICATION_ID, notification, ServiceInfo\.FOREGROUND_SERVICE_TYPE_LOCATION\);/);
  assert.match(methodBody(code.service, 'public int onStartCommand('), /return START_NOT_STICKY;/, 'START_NOT_STICKY');
  assert.doesNotMatch(code.service, /START_STICKY|START_REDELIVER_INTENT/, 'the system never brings sharing back by itself');
  const begin = methodBody(code.service, 'private void begin(Intent intent)');
  assert.ok(begin.indexOf('ServiceCompat.startForeground(') < begin.indexOf('tripFrom(intent)'), 'startForeground comes first on every start, or Android ends the app');

  // Ends on the server's word, the time limit, the notification and the page.
  const afterPost = methodBody(code.service, 'private void afterPost(Trip t, Reply reply, double lat, double lng, long at)');
  assert.match(afterPost, /if \(reply\.status == 401 \|\| reply\.status == 403 \|\| reply\.status == 404 \|\| reply\.status == 410\) \{\s*end\(\);\s*return;\s*\}/, 'a 401, 403, 404 or 410 ends sharing');
  assert.match(afterPost, /if \(reply\.status == 429\) \{[\s\S]*?t\.lastAt = at;[\s\S]*?return;\s*\}/, 'a 429 counts as posted');
  assert.match(begin, /handler\.postDelayed\(timeLimit, Math\.max\(0L, next\.expiresAt - System\.currentTimeMillis\(\)\)\);/, 'the time limit is armed at the start');
  assert.match(methodBody(code.service, 'private void onFix(Location location)'), /if \(System\.currentTimeMillis\(\) >= t\.expiresAt\) \{\s*end\(\);/, 'and checked on every position (a sleeping timer can run late)');
  assert.match(methodBody(code.service, 'private void userStop()'), /stopAndTell\(t, null\);/, 'Stop sharing in the notification stops and tells the server');
  const stopAndTell = methodBody(code.service, 'private void stopAndTell(final Trip t, @Nullable String reason)');
  assert.match(stopAndTell, /for \(int attempt = 0; attempt < STOP_ATTEMPTS; attempt \+= 1\) \{[\s\S]*?Reply reply = send\(t\.postUrl, t\.token, "\{\\"action\\":\\"stop\\"\}"\);\s*if \(stopConfirmed\(reply\.status\)\) break;/, 'the stop is tried again until the server takes it');
  assert.ok(stopAndTell.indexOf('removeUpdates();') < stopAndTell.indexOf('poster.execute('), 'collecting stops before the server is told');
  assert.ok(stopAndTell.indexOf('ServiceCompat.stopForeground(') < stopAndTell.indexOf('poster.execute('), 'and the notification goes at once');
  assert.match(methodBody(code.service, 'private static boolean stopConfirmed(int status)'), /status >= 200 && status < 300\) \|\| status == 401 \|\| status == 403 \|\| status == 404 \|\| status == 410/);
  // Location turned off mid-trip ends sharing, and the page reads why.
  assert.match(code.service, /public void onLocationAvailability\(@NonNull LocationAvailability availability\) \{\s*if \(!availability\.isLocationAvailable\(\) && !locationEnabled\(\)\) locationTurnedOff\(\);/);
  assert.match(methodBody(code.service, 'private void locationTurnedOff()'), /stopAndTell\(t, END_LOCATION_OFF\);/);
  assert.match(begin, /^\s*lastEndReason = null;/, 'a new start clears the last reason');
  const javaOff = (service.match(/static final String END_LOCATION_OFF = "([^"]+)";/) || [])[1];
  assert.equal(javaOff, (share.match(/var NATIVE_LOCATION_OFF = '([^']+)';/) || [])[1], 'the page reads the reason the service writes');
  assert.match(share, /status\.endReason === NATIVE_LOCATION_OFF/);
  assert.match(code.service, /\.setAction\(ACTION_USER_STOP\)/, 'the notification has the Stop sharing action');
  assert.match(methodBody(code.plugin, 'public void stop(PluginCall call)'), /if \(EnRouteShareService\.mayBeRunning\(\)\) \{[\s\S]*?context\.startService\(intent\);/, 'stop() is delivered after any start already sent');
  assert.match(methodBody(code.plugin, LAUNCH), /EnRouteShareService\.markStartRequested\(\);\s*try \{\s*ContextCompat\.startForegroundService\(context, intent\);/, 'a start is marked before it is sent');
  assert.match(methodBody(code.service, 'public void onDestroy()'), /removeUpdates\(\);[\s\S]*ServiceCompat\.stopForeground\(this, ServiceCompat\.STOP_FOREGROUND_REMOVE\);/, 'destroyed means no updates and no notification');

  // The trip token: in a header, in memory, never logged.
  assert.match(code.service, /connection\.setRequestProperty\("X-AAE-Trip-Token", token\);/, 'points carry the trip token');
  assert.doesNotMatch(code.service + code.plugin, /"Authorization"/, 'never the Easer\'s sign-in');
  assert.doesNotMatch(code.service + code.plugin, /SharedPreferences|getSharedPreferences|openFileOutput|FileOutputStream|getFilesDir|getCacheDir|SQLite|DataStore/, 'no SharedPreferences, no files: the token and the point live in memory only');
  assert.doesNotMatch(code.service + code.plugin, /\bLog\.[a-z]+\(|printStackTrace|System\.out/, 'nothing is logged, so no position or token can be');
  assert.match(code.service, /connection\.setInstanceFollowRedirects\(false\);/, 'a redirect never carries the token elsewhere');

  // One point, never a route; status() never returns a coordinate.
  assert.doesNotMatch(code.service, /\bList<|ArrayList|ArrayDeque|LinkedList|Location\[\]|double\[\]/, 'the service keeps one point, never a list');
  const snapshot = methodBody(code.service, 'static final class Snapshot');
  assert.doesNotMatch(snapshot, /lat|lng|accuracy|token/i, 'the status snapshot holds no coordinate and no token');
  assert.doesNotMatch(methodBody(code.plugin, 'public void status(PluginCall call)'), /lat|lng|accuracy|token/i, 'status() returns no coordinate and no token');
  const body = methodBody(code.service, 'private void post(final Trip t, final double lat, final double lng, double accuracy, long fixAgeSeconds, final long at)');
  assert.deepEqual([...body.matchAll(/point\.put\("(\w+)"/g)].map((m) => m[1]), ['action', 'lat', 'lng', 'accuracy', 'fixAgeSeconds', 'client'], 'the point body the server reads, and nothing else');
  assert.match(body, /point\.put\("client", "android"\);/);

  // No rule of its own: the server's numbers arrive in the start intent.
  const ruleNumbers = new Set([EN_ROUTE_CLIENT_RULES.minIntervalSeconds * 1000, EN_ROUTE_CLIENT_RULES.heartbeatSeconds * 1000, EN_ROUTE_CLIENT_RULES.minMoveMetres, EN_ROUTE_CLIENT_RULES.maxAccuracyMetres].map(String));
  // Unit conversions (seconds to milliseconds) are not rules.
  const literals = [...(code.service + code.plugin).replace(/ \* 1000L\b/g, '').matchAll(/\b(\d+)(?:\.\d+)?[LDF]?\b/g)].map((m) => m[1]);
  assert.deepEqual(literals.filter((n) => ruleNumbers.has(n)), [], 'no interval, distance or accuracy rule is written in the Java');

  // The post rule is the page's _shouldPost, case for case.
  const javaToJs = (src) => src.replace(/\b(?:long|double|int|boolean)\s+(\w+)\s*=/g, 'let $1 =');
  const shouldPostJava = Function('t', 'lat', 'lng', 'accuracy', 'now', 'isFinite', 'metresBetween',
    javaToJs(methodBody(code.service, 'private static boolean shouldPost(Trip t, double lat, double lng, double accuracy, long now)')));
  const metresJava = Function('lat1', 'lng1', 'lat2', 'lng2', javaToJs(methodBody(code.service, 'private static double metresBetween(double lat1, double lng1, double lat2, double lng2)')));
  const pageSandbox = { window: {}, document: { addEventListener() {} }, navigator: {}, localStorage: { getItem() { return null; } } };
  pageSandbox.window = Object.assign(pageSandbox, { addEventListener() {} });
  vm.runInNewContext(share, pageSandbox);
  const shouldPostPage = pageSandbox.AAEEnRouteShare._shouldPost;
  const rules = EN_ROUTE_CLIENT_RULES;
  const trip = (last) => ({
    minIntervalMs: rules.minIntervalSeconds * 1000, heartbeatMs: rules.heartbeatSeconds * 1000, minMoveM: rules.minMoveMetres, maxAccuracyM: rules.maxAccuracyMetres,
    hasLast: !!last, lastLat: last ? last.lat : NaN, lastLng: last ? last.lng : NaN, lastAt: last ? last.at : 0,
  });
  const T0 = 1_000_000;
  const metres = (m) => m / 111195;
  let compared = 0;
  for (const last of [null, { lat: 30.25, lng: -97.75, at: T0 }]) {
    for (const seconds of [0, 1, rules.minIntervalSeconds - 1, rules.minIntervalSeconds, rules.minIntervalSeconds + 1, rules.heartbeatSeconds - 1, rules.heartbeatSeconds, rules.heartbeatSeconds * 3]) {
      for (const moved of [0, rules.minMoveMetres - 1, rules.minMoveMetres + 1, rules.minMoveMetres * 10]) {
        for (const accuracy of [5, rules.maxAccuracyMetres, rules.maxAccuracyMetres + 1]) {
          const fix = { lat: 30.25 + metres(moved), lng: -97.75, accuracy };
          const now = T0 + seconds * 1000;
          const page = shouldPostPage(last, fix, now, rules);
          const phone = shouldPostJava(trip(last), fix.lat, fix.lng, accuracy, now, Number.isFinite, metresJava);
          assert.equal(phone, page, `the Android post rule matches the page: last=${!!last} ${seconds}s ${moved}m ±${accuracy}m`);
          compared += 1;
        }
      }
    }
  }
  assert.ok(compared >= 150);

  // Every word the Easer reads comes from en-route-share.js (one owner of the copy).
  const copyBlock = share.slice(share.indexOf('notification: {'), share.indexOf('},', share.indexOf('notification: {')));
  const words = [...copyBlock.matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.equal(words.length, 5, 'the notification words were read');
  const javaStrings = [...(code.service + code.plugin).matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]);
  for (const text of words) assert.ok(!javaStrings.some((literal) => literal.includes(text)), `"${text}" lives only in en-route-share.js`);
  const pageWords = [...share.slice(share.indexOf('var COPY = {'), share.indexOf('\n  };', share.indexOf('var COPY = {'))).matchAll(/'((?:[^'\\]|\\.)*)'/g)].map((m) => m[1]).filter((text) => text.length > 12);
  assert.ok(pageWords.length >= 20, 'the page copy was read');
  assert.deepEqual(javaStrings.filter((literal) => pageWords.some((text) => literal.includes(text))), [], 'no Easer sentence is written in the Java');
  assert.match(methodBody(code.plugin, 'private Intent startIntent(PluginCall call)'), /if \(blank\(channelName\) \|\| blank\(channelDescription\) \|\| blank\(title\) \|\| blank\(text\) \|\| blank\(stopLabel\)\) return null;/, 'no notification without the page\'s words');
  assert.doesNotMatch(read('mobile/android/app/src/main/res/values/strings.xml'), /location|sharing/i, 'and no second copy in strings.xml');

  // Built with the libraries it needs.
  const gradle = read('mobile/android/app/build.gradle');
  assert.match(gradle, /implementation "com\.google\.android\.gms:play-services-location:\$playServicesLocationVersion"/);
  assert.match(gradle, /implementation "androidx\.core:core:\$androidxCoreVersion"/, 'ServiceCompat.startForeground with a type needs androidx.core 1.12 or later');
  assert.match(read('mobile/android/variables.gradle'), /playServicesLocationVersion = '21\.\d+\.\d+'/);
  const core = (read('mobile/android/variables.gradle').match(/androidxCoreVersion = '(\d+)\.(\d+)/) || []).slice(1).map(Number);
  assert.ok(core[0] > 1 || core[1] >= 12, 'androidx.core is 1.12 or later');
  console.log('PASS Android location on the way: a location foreground service started only by the tap, pinned URL, server rules, ends on 410 and the time limit, one point in memory, no copy of its own.');
}

console.log('PASS native app: website untouched (bridge inert, web push unchanged, app kept out of deploys); native push sends, logs, and cleans up only dead devices.');

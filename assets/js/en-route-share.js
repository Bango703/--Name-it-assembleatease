// Location sharing on the way to a job, for the Easer pages (optional).
//
// Inert unless GET /api/assembler/en-route-sharing answers available: true
// (EN_ROUTE_SHARING_ENABLED on and migration 148 applied). The server owns every
// rule in api/_en-route-location.js: how often, how far, how long. This file
// holds no rule of its own, keeps only the latest fix in memory, and never
// writes a position or the trip token to storage.
//
// It also owns every word an Easer reads about this feature on the website and
// in the Android app, the notification included, so one file says it.
//
// Two ways to share:
//  - Android app: the in-repo EnRouteShare plugin runs a foreground service.
//    This file starts it, stops it and reads its status. It does not watch.
//  - Web: watchPosition while the page is visible. A hidden page pauses.
(function () {
  'use strict';
  if (window.AAEEnRouteShare) return;

  var SHARE_URL = '/api/booking/en-route-location';
  var NATIVE_POST_URL = 'https://www.assembleatease.com/api/booking/en-route-location';
  var CONSENT_URL = '/api/assembler/en-route-sharing';
  var DEVICE_KEY = 'aae_en_route_device';
  var RULE_KEYS = ['minIntervalSeconds', 'minMoveMetres', 'heartbeatSeconds', 'etaRefreshSeconds', 'maxAccuracyMetres', 'maxMinutes', 'staleAfterSeconds'];
  // Statuses after On the way. A booking still reading 'confirmed' is not
  // trusted to end a share: a poll that started before the tap can say that.
  // The server ends a real revert at the next point (410).
  var PAST_EN_ROUTE = ['arrived', 'in_progress', 'completed', 'cancelled', 'declined', 'refunded'];
  var SERVER_ENDED = [401, 403, 404, 410];
  var WATCH_OPTIONS = { enableHighAccuracy: true, maximumAge: 10000, timeout: 60000 };
  var START_RETRY_MS = 1500;
  // Waits before each try to end a share on the server.
  var STOP_RETRY_MS = [0, 2000, 5000, 12000];
  // The service's reason for ending by itself (EnRouteShareService.END_LOCATION_OFF).
  var NATIVE_LOCATION_OFF = 'location_off';

  function hoursText(minutes) {
    var hours = Math.round((Number(minutes) / 60) * 10) / 10;
    return hours === 1 ? '1 hour' : hours + ' hours';
  }

  var COPY = {
    sheetTitle: 'Share your location on the way?',
    sheetLines: function (hours) {
      return [
        'We see where you are on a map, and the customer sees about how many minutes away you are.',
        'Sharing stops when you tap Arrived, when you tap Stop sharing, or ' + hours + ' after you tap On My Way.',
        'It is never used for ratings, job offers or pay.',
      ];
    },
    sheetWeb: 'Sharing pauses while this page is closed or your screen is off.',
    // Google Play prominent disclosure for the Android app.
    sheetAndroid: 'AssembleAtEase collects your location from when you tap On My Way to when you tap Arrived, even when the app is closed or not in use.',
    sheetFootnote: 'Change this any time in your profile.',
    share: 'Share location',
    dontShare: 'Don\'t share',
    starting: 'Starting location sharing',
    sharingWeb: 'Sharing your location while this page is open',
    sharingAndroid: 'Sharing your location',
    stopSharing: 'Stop sharing',
    stopSharingLabel: 'Stop sharing your location',
    blockedWeb: 'Location is blocked for this site. Allow it in your browser settings, then tap Share location.',
    blockedAndroid: 'Location is off for the app. Turn it on in Settings.',
    preciseOffAndroid: 'Precise location is off for the app. Turn it on in Settings.',
    notificationsOff: 'Notifications are off for the app. Turn them on in Settings.',
    locationServicesOff: 'Location is turned off on this phone. Turn it on, then tap Share location.',
    openSettings: 'Open Settings',
    startFailed: 'Location sharing did not start. Try again.',
    stopped: 'Location sharing stopped.',
    stopping: 'Stopping location sharing',
    stopFailed: 'Location sharing did not stop. Try again.',
    stoppedAfter: function (hours) { return 'Location sharing stopped after ' + hours + '.'; },
    saving: 'Saving…',
    notSaved: 'Your location sharing setting could not be saved. Try again.',
    notification: {
      channelName: 'Location sharing',
      channelDescription: 'Shown when you share your location on the way to a job.',
      title: 'Sharing your location',
      text: 'Stops when you tap Arrived.',
      stopLabel: 'Stop sharing',
    },
    profile: {
      title: 'Location',
      label: 'Share location on the way',
      description: 'On the way to a job, we see where you are and the customer sees about how many minutes away you are.',
      on: 'Location sharing is on.',
      off: 'Location sharing is off.',
    },
  };

  var cfg = { getToken: null, openSheet: null, onChange: null, canWatch: true };
  var pref = { loaded: false, available: false, choice: 'undecided', maxMinutes: 0, rules: null, activeShare: null };
  var ready = null;
  var session = null;
  var notices = {};
  var unstartable = {};
  var resumeTried = {};
  var pendingStarts = {};
  // Stops the server has not confirmed yet: bookingId -> { bookingId, token }.
  var unconfirmedStops = {};
  var rows = [];
  var lastBookings = null;

  // ── Environment ───────────────────────────────────────────────────────────
  function plugin() {
    var cap = window.Capacitor;
    try {
      if (!cap || typeof cap.isNativePlatform !== 'function' || !cap.isNativePlatform()) return null;
      if (typeof cap.getPlatform !== 'function' || cap.getPlatform() !== 'android') return null;
      if (typeof cap.isPluginAvailable !== 'function' || !cap.isPluginAvailable('EnRouteShare')) return null;
      return (cap.Plugins && cap.Plugins.EnRouteShare) || null;
    } catch (e) {
      return null;
    }
  }

  function canWatchHere() {
    return cfg.canWatch !== false && !!(navigator.geolocation && typeof navigator.geolocation.watchPosition === 'function');
  }

  function mode() {
    if (plugin()) return 'native';
    return canWatchHere() ? 'web' : null;
  }

  function client() {
    return plugin() ? 'android' : 'web';
  }

  function validRules(rules) {
    if (!rules || typeof rules !== 'object') return null;
    var out = {};
    for (var i = 0; i < RULE_KEYS.length; i += 1) {
      var value = Number(rules[RULE_KEYS[i]]);
      if (!Number.isFinite(value) || value <= 0) return null;
      out[RULE_KEYS[i]] = value;
    }
    return out;
  }

  function bearer() {
    if (typeof cfg.getToken !== 'function') return Promise.resolve(null);
    try {
      return Promise.resolve(cfg.getToken()).catch(function () { return null; });
    } catch (e) {
      return Promise.resolve(null);
    }
  }

  function readJson(response) {
    return response.json().catch(function () { return null; });
  }

  // ── Device marker: which booking this device shares for. Never a position or the token.
  function readMarker() {
    try {
      var raw = window.localStorage.getItem(DEVICE_KEY);
      var marker = raw ? JSON.parse(raw) : null;
      return marker && typeof marker.bookingId === 'string' ? marker : null;
    } catch (e) {
      return null;
    }
  }

  // stopping: a Stop sharing the server has not confirmed. A reload tries it
  // again with the sign-in, and never resumes that share.
  function writeMarker(bookingId, stopping) {
    var marker = { bookingId: bookingId, startedAt: new Date(Date.now()).toISOString() };
    if (stopping) marker.stopping = true;
    try { window.localStorage.setItem(DEVICE_KEY, JSON.stringify(marker)); } catch (e) { /* storage off: no resume */ }
  }

  function removeMarker() {
    try { window.localStorage.removeItem(DEVICE_KEY); } catch (e) { /* nothing stored */ }
  }

  // ── The post rule (EnRouteShareService.shouldPost in the Android app is the same) ──
  function metresBetween(a, b) {
    var rad = Math.PI / 180;
    var dLat = (b.lat - a.lat) * rad;
    var dLng = (b.lng - a.lng) * rad;
    var h = Math.sin(dLat / 2) * Math.sin(dLat / 2)
      + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(h)));
  }

  function _shouldPost(last, fix, now, rules) {
    if (!rules || !fix) return false;
    if (!(Number(fix.accuracy) <= rules.maxAccuracyMetres)) return false;
    if (!last || !Number.isFinite(last.at)) return true;
    var elapsed = (now - last.at) / 1000;
    if (elapsed >= rules.heartbeatSeconds) return true;
    if (elapsed < rules.minIntervalSeconds) return false;
    if (!Number.isFinite(last.lat) || !Number.isFinite(last.lng)) return false;
    return metresBetween(last, fix) >= rules.minMoveMetres;
  }

  // ── State and change notices ──────────────────────────────────────────────
  function state() {
    return {
      available: pref.available,
      choice: pref.choice,
      maxMinutes: pref.maxMinutes,
      mode: pref.available ? mode() : null,
      bookingId: session ? session.bookingId : null,
      starting: !!(session && session.status === 'starting'),
      sharing: !!(session && session.status === 'sharing'),
    };
  }

  function notify(event) {
    var live = [];
    for (var i = 0; i < rows.length; i += 1) {
      if (rows[i].el && rows[i].el.isConnected) {
        live.push(rows[i]);
        paint(rows[i]);
      }
    }
    rows = live;
    if (typeof cfg.onChange === 'function') {
      try { cfg.onChange(state(), event || null); } catch (e) { /* the page's handler never breaks sharing */ }
    }
  }

  function applyPreference(data) {
    var rules = data ? validRules(data.rules) : null;
    var maxMinutes = data ? Number(data.maxMinutes) : 0;
    pref.loaded = true;
    pref.available = !!(data && data.available === true && rules && Number.isFinite(maxMinutes) && maxMinutes > 0);
    pref.choice = data && ['on', 'off', 'undecided'].indexOf(data.choice) >= 0 ? data.choice : 'undecided';
    pref.maxMinutes = pref.available ? maxMinutes : 0;
    pref.rules = pref.available ? rules : null;
    var share = pref.available && data.activeShare && typeof data.activeShare.bookingId === 'string' ? data.activeShare : null;
    pref.activeShare = share ? { bookingId: share.bookingId, endsAt: share.endsAt || null, client: share.client || null } : null;
    if (!pref.available && session) endLocal('unavailable');
  }

  // ── Init: one GET, then everything else waits on it ───────────────────────
  function init(options) {
    options = options || {};
    if (typeof options.getToken === 'function') cfg.getToken = options.getToken;
    if (Object.prototype.hasOwnProperty.call(options, 'openSheet')) cfg.openSheet = typeof options.openSheet === 'function' ? options.openSheet : null;
    if (typeof options.onChange === 'function') cfg.onChange = options.onChange;
    if (Object.prototype.hasOwnProperty.call(options, 'canWatch')) cfg.canWatch = options.canWatch !== false;
    if (!ready) {
      ready = bearer().then(function (token) {
        if (!token) return null;
        return fetch(CONSENT_URL + '?client=' + client(), { headers: { Authorization: 'Bearer ' + token }, cache: 'no-store' })
          .then(function (response) { return response.ok ? readJson(response) : null; });
      }).catch(function () {
        return null;
      }).then(function (data) {
        applyPreference(data);
        notify();
        if (lastBookings) reconcile(lastBookings);
        return state();
      });
    }
    return ready;
  }

  // ── Start ─────────────────────────────────────────────────────────────────
  function afterEnRoute(bookingId, booking) {
    if (!ready) return;
    ready.then(function () {
      if (!pref.available || !mode() || !bookingId) return;
      if (booking && booking._crew_role === 'helper') return;
      delete notices[bookingId];
      delete unstartable[bookingId];
      if (pref.choice === 'on') start(bookingId);
      else if (pref.choice === 'undecided' && cfg.openSheet) cfg.openSheet(bookingId);
    }).catch(function () { /* never in the way of On the way */ });
  }

  function requestStart(bookingId, attempt) {
    return bearer().then(function (token) {
      if (!token) return { status: 401, body: null };
      return fetch(SHARE_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({ action: 'start', bookingId: bookingId, client: client() }),
      }).then(function (response) {
        return readJson(response).then(function (body) { return { status: response.status, body: body }; });
      });
    }).catch(function () {
      return { status: 0, body: null };
    }).then(function (reply) {
      if ((reply.status === 0 || reply.status >= 500) && attempt === 0) {
        return new Promise(function (resolve) { setTimeout(resolve, START_RETRY_MS); })
          .then(function () { return requestStart(bookingId, 1); });
      }
      return reply;
    });
  }

  function start(bookingId) {
    if (!ready) return Promise.resolve(false);
    return ready.then(function () {
      if (!pref.available || !mode() || typeof bookingId !== 'string' || !bookingId) return false;
      if (session && session.bookingId === bookingId) return true;
      if (pendingStarts[bookingId]) return pendingStarts[bookingId];
      // A new start for the job replaces a stop still being tried, so that stop
      // can never end the new share.
      if (unconfirmedStops[bookingId]) {
        unconfirmedStops[bookingId].cancelled = true;
        delete unconfirmedStops[bookingId];
      }
      if (session) endLocal('replaced');
      delete notices[bookingId];
      var s = { bookingId: bookingId, status: 'starting', mode: mode(), token: null, endsAt: 0, rules: null, last: null, watchId: null, heartbeat: null, endTimer: null, nativeCheck: null, inFlight: false, retryAt: 0, paused: false, forceNext: false };
      session = s;
      notify();
      var attempt = requestStart(bookingId, 0).then(function (reply) {
        return handleStartReply(s, reply);
      }).catch(function () {
        return failStart(s, COPY.startFailed);
      }).then(function (result) {
        delete pendingStarts[bookingId];
        return result;
      });
      pendingStarts[bookingId] = attempt;
      return attempt;
    });
  }

  function handleStartReply(s, reply) {
    var body = reply.body || {};
    if (session !== s) {
      // Stopped while the start was in flight: end the share it opened.
      if (reply.status === 200 && body.sharing === true && typeof body.token === 'string' && body.token) {
        stopOnServer({ bookingId: s.bookingId, token: body.token });
      }
      return false;
    }
    if (reply.status === 200 && body.sharing === true && typeof body.token === 'string' && body.token) {
      var rules = validRules(body.rules);
      var endsAt = Date.parse(body.endsAt);
      if (rules && Number.isFinite(endsAt) && endsAt > Date.now()) return begin(s, body.token, endsAt, rules);
      return failStart(s, COPY.startFailed);
    }
    if (reply.status === 200 && body.sharing === false) {
      if (window.console && typeof console.info === 'function') console.info('[en-route-share] not started:', body.reason || 'unknown');
      session = null;
      if (body.reason === 'off' || body.reason === 'unavailable') {
        pref.available = false;
        pref.activeShare = null;
      } else if (body.reason === 'not_consented') {
        pref.choice = 'undecided';
      } else {
        unstartable[s.bookingId] = body.reason || 'not_started';
      }
      removeMarker();
      notify({ type: 'not_started', bookingId: s.bookingId });
      return false;
    }
    var serverReason = reply.status >= 400 && reply.status < 500 && body.error ? String(body.error) : null;
    return failStart(s, serverReason || COPY.startFailed);
  }

  function failStart(s, text) {
    if (session !== s) return false;
    session = null;
    notices[s.bookingId] = { kind: 'error', text: text, action: 'share' };
    notify({ type: 'notice', bookingId: s.bookingId, text: text, tone: 'error' });
    return false;
  }

  function begin(s, token, endsAt, rules) {
    s.token = token;
    s.endsAt = endsAt;
    s.rules = rules;
    pref.activeShare = { bookingId: s.bookingId, endsAt: new Date(endsAt).toISOString(), client: client() };
    writeMarker(s.bookingId);
    armEndTimer(s);
    if (s.mode === 'native') return beginNative(s);
    watch(s);
    return true;
  }

  function armEndTimer(s) {
    var wait = s.endsAt - Date.now();
    s.endTimer = setTimeout(function () {
      if (session === s) endLocal('time_limit');
    }, Math.max(0, Math.min(wait, 2147483000)));
  }

  // ── Android app ───────────────────────────────────────────────────────────
  function beginNative(s) {
    var native = plugin();
    if (!native) return failStart(s, COPY.startFailed);
    return Promise.resolve().then(function () {
      return native.start({
        bookingId: s.bookingId,
        postUrl: NATIVE_POST_URL,
        token: s.token,
        expiresAt: s.endsAt,
        minIntervalMs: s.rules.minIntervalSeconds * 1000,
        minMoveM: s.rules.minMoveMetres,
        heartbeatMs: s.rules.heartbeatSeconds * 1000,
        maxAccuracyM: s.rules.maxAccuracyMetres,
        channelName: COPY.notification.channelName,
        channelDescription: COPY.notification.channelDescription,
        title: COPY.notification.title,
        text: COPY.notification.text,
        stopLabel: COPY.notification.stopLabel,
      });
    }).then(function () {
      if (session !== s) return false;
      watchNative(s);
      return true;
    }, function (error) {
      if (session !== s) return false;
      stopOnServer(s);
      endLocal('failed', { notice: nativeRefusal(error && error.code), native: false });
      return false;
    });
  }

  // Each refusal from EnRouteSharePlugin, in the Easer's words.
  function nativeRefusal(code) {
    if (code === 'PERMISSION_DENIED') return { kind: 'blocked', text: COPY.blockedAndroid, action: 'settings' };
    if (code === 'PRECISE_DENIED') return { kind: 'blocked', text: COPY.preciseOffAndroid, action: 'settings' };
    if (code === 'NOTIFICATIONS_OFF') return { kind: 'blocked', text: COPY.notificationsOff, action: 'settings' };
    if (code === 'LOCATION_OFF') return { kind: 'blocked', text: COPY.locationServicesOff, action: 'share' };
    return { kind: 'error', text: COPY.startFailed, action: 'share' };
  }

  // "Sharing" only once the service reports the server stored a point
  // (lastStoredAt). A 200 that stored nothing (an imprecise fix) is not enough.
  function nativeStored(status) {
    var stored = Number(status && status.lastStoredAt);
    return Number.isFinite(stored) && stored > 0;
  }

  function watchNative(s) {
    if (s.nativeCheck) clearInterval(s.nativeCheck);
    s.nativeCheck = setInterval(function () { checkNative(s); }, s.rules.minIntervalSeconds * 1000);
  }

  function checkNative(s) {
    var native = plugin();
    if (!native || session !== s) return;
    Promise.resolve().then(function () { return native.status(); }).then(function (status) {
      if (session !== s || !status) return;
      if (!status.active || status.bookingId !== s.bookingId) {
        // Ended on the phone (the notification, Location turned off, the
        // service stopped): the server is told too, and only its answer says stopped.
        var target = { bookingId: s.bookingId, token: s.token };
        if (status.endReason === NATIVE_LOCATION_OFF) {
          stopOnServer(target);
          endLocal('ended', { native: false, notice: { kind: 'blocked', text: COPY.locationServicesOff, action: 'share' } });
          return;
        }
        endLocal('stopping', { native: false, notice: { kind: 'pending', text: COPY.stopping, action: null } });
        confirmStop(target);
        return;
      }
      if (nativeStored(status) && s.status !== 'sharing') {
        s.status = 'sharing';
        notify();
      }
    }).catch(function () { /* status unknown: leave the row as it is */ });
  }

  function adoptNative(bookingId, status) {
    var expiresAt = Number(status.expiresAt);
    var endsAt = Number.isFinite(expiresAt) && expiresAt > 0 ? expiresAt : Date.parse(pref.activeShare && pref.activeShare.endsAt);
    if (!Number.isFinite(endsAt) || endsAt <= Date.now()) return;
    var s = { bookingId: bookingId, status: nativeStored(status) ? 'sharing' : 'starting', mode: 'native', token: null, endsAt: endsAt, rules: pref.rules, last: null, watchId: null, heartbeat: null, endTimer: null, nativeCheck: null, inFlight: false, retryAt: 0, paused: false, forceNext: false };
    session = s;
    armEndTimer(s);
    watchNative(s);
    notify();
  }

  function nativeStop(bookingId) {
    var native = plugin();
    if (!native) return;
    Promise.resolve().then(function () {
      if (!bookingId) return native.stop();
      return Promise.resolve(native.status()).then(function (status) {
        if (status && status.active && status.bookingId === bookingId) return native.stop();
        return null;
      });
    }).catch(function () { /* the service also stops itself at its time limit and on a 410 */ });
  }

  function openSettings() {
    var native = plugin();
    if (!native || typeof native.openSettings !== 'function') return;
    Promise.resolve().then(function () { return native.openSettings(); }).catch(function () { /* nothing to open */ });
  }

  // ── Web ───────────────────────────────────────────────────────────────────
  function watch(s) {
    if (s.mode !== 'web' || s.watchId != null || session !== s) return;
    if (document.visibilityState === 'hidden') {
      s.paused = true;
      return;
    }
    var geo = navigator.geolocation;
    s.paused = false;
    s.watchId = geo.watchPosition(function (position) { onFix(s, position, false); }, function (error) { onError(s, error); }, WATCH_OPTIONS);
    s.heartbeat = setInterval(function () {
      if (session !== s || s.paused) return;
      geo.getCurrentPosition(function (position) { onFix(s, position, true); }, function (error) { onError(s, error); }, WATCH_OPTIONS);
    }, s.rules.heartbeatSeconds * 1000);
  }

  function unwatch(s) {
    if (s.watchId != null) {
      try { navigator.geolocation.clearWatch(s.watchId); } catch (e) { /* already cleared */ }
      s.watchId = null;
    }
    if (s.heartbeat) {
      clearInterval(s.heartbeat);
      s.heartbeat = null;
    }
  }

  function onFix(s, position, heartbeat) {
    if (session !== s || s.mode !== 'web' || !s.token || s.paused) return;
    var now = Date.now();
    if (now >= s.endsAt) {
      endLocal('time_limit');
      return;
    }
    var coords = position && position.coords;
    if (!coords) return;
    var fix = { lat: Number(coords.latitude), lng: Number(coords.longitude), accuracy: Number(coords.accuracy) };
    if (!Number.isFinite(fix.lat) || !Number.isFinite(fix.lng) || !Number.isFinite(fix.accuracy)) return;
    if (s.inFlight || now < s.retryAt) return;
    var sinceLast = s.last && Number.isFinite(s.last.at) ? now - s.last.at : Infinity;
    var due = _shouldPost(s.last, fix, now, s.rules)
      || ((heartbeat || s.forceNext) && fix.accuracy <= s.rules.maxAccuracyMetres && sinceLast >= s.rules.minIntervalSeconds * 1000);
    if (!due) return;
    var stamp = Number(position.timestamp);
    var fixAgeSeconds = Number.isFinite(stamp) ? Math.max(0, Math.round((now - stamp) / 1000)) : 0;
    postPoint(s, fix, fixAgeSeconds, now);
  }

  function postPoint(s, fix, fixAgeSeconds, now) {
    s.inFlight = true;
    var request;
    try {
      request = fetch(SHARE_URL, {
        method: 'POST',
        keepalive: true,
        headers: { 'Content-Type': 'application/json', 'X-AAE-Trip-Token': s.token },
        body: JSON.stringify({ action: 'point', lat: fix.lat, lng: fix.lng, accuracy: fix.accuracy, fixAgeSeconds: fixAgeSeconds, client: 'web' }),
      });
    } catch (e) {
      request = Promise.reject(e);
    }
    return Promise.resolve(request).then(function (response) {
      s.inFlight = false;
      if (session !== s) return null;
      if (response.status >= 200 && response.status < 300) {
        s.last = { lat: fix.lat, lng: fix.lng, at: now };
        s.forceNext = false;
        return readJson(response).then(function (body) {
          if (session === s && body && body.stored === true && s.status !== 'sharing') {
            s.status = 'sharing';
            notify();
          }
        });
      }
      if (SERVER_ENDED.indexOf(response.status) >= 0) {
        return readJson(response).then(function (body) {
          if (session !== s) return;
          var reason = body && body.reason;
          if (reason === 'off' || reason === 'unavailable') pref.available = false;
          endLocal(reason === 'time_limit' ? 'time_limit' : 'ended');
        });
      }
      if (response.status === 429) {
        s.last = { lat: s.last ? s.last.lat : fix.lat, lng: s.last ? s.last.lng : fix.lng, at: now };
        return null;
      }
      s.retryAt = Date.now() + s.rules.minIntervalSeconds * 1000;
      return null;
    }, function () {
      s.inFlight = false;
      if (session === s) s.retryAt = Date.now() + s.rules.minIntervalSeconds * 1000;
    });
  }

  function onError(s, error) {
    if (session !== s || !error || error.code !== 1) return;
    stopOnServer(s);
    endLocal('blocked');
  }

  function pause() {
    var s = session;
    if (!s || s.mode !== 'web' || !s.token) return;
    unwatch(s);
    s.paused = true;
  }

  function resume() {
    var s = session;
    if (s && s.mode === 'web' && s.token && s.paused) {
      if (Date.now() >= s.endsAt) {
        endLocal('time_limit');
        return;
      }
      s.forceNext = true;
      watch(s);
    }
    // Back from Settings: offer Share location again.
    var changed = false;
    Object.keys(notices).forEach(function (bookingId) {
      if (notices[bookingId] && notices[bookingId].action === 'settings') {
        delete notices[bookingId];
        changed = true;
      }
    });
    if (changed) notify();
  }

  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden') pause();
    else resume();
  });
  window.addEventListener('pagehide', pause);
  window.addEventListener('pageshow', function () {
    if (document.visibilityState !== 'hidden') resume();
  });

  // ── End and stop ──────────────────────────────────────────────────────────
  function noticeFor(reason, s) {
    if (reason === 'time_limit') return { kind: 'stopped', text: COPY.stoppedAfter(hoursText(pref.maxMinutes)), action: null };
    if (reason === 'ended' || reason === 'user') return { kind: 'stopped', text: COPY.stopped, action: 'share' };
    if (reason === 'blocked') {
      return s.mode === 'native'
        ? { kind: 'blocked', text: COPY.blockedAndroid, action: 'settings' }
        : { kind: 'blocked', text: COPY.blockedWeb, action: 'share' };
    }
    return null;
  }

  function endLocal(reason, options) {
    options = options || {};
    var s = session;
    if (!s) return;
    session = null;
    unwatch(s);
    if (s.endTimer) clearTimeout(s.endTimer);
    if (s.nativeCheck) clearInterval(s.nativeCheck);
    if (s.mode === 'native' && options.native !== false) nativeStop();
    removeMarker();
    if (pref.activeShare && pref.activeShare.bookingId === s.bookingId) pref.activeShare = null;
    if (reason === 'time_limit') unstartable[s.bookingId] = 'time_limit';
    var notice = options.notice || noticeFor(reason, s);
    if (notice) notices[s.bookingId] = notice;
    else delete notices[s.bookingId];
    if (notice && notice.kind === 'pending') {
      notify({ type: 'ended', bookingId: s.bookingId, reason: reason });
      return;
    }
    notify(notice
      ? { type: 'notice', bookingId: s.bookingId, text: notice.text, tone: notice.kind === 'stopped' ? 'info' : 'error' }
      : { type: 'ended', bookingId: s.bookingId, reason: reason });
  }

  // One request to end a share on the server: the trip token, or the sign-in
  // with the booking when this page has no token (a reload, the app's service).
  // True once the server says it is over: a stop it took, a token it no longer
  // knows, a job no longer this Easer's.
  function stopOnce(target) {
    var headers = { 'Content-Type': 'application/json' };
    var body = { action: 'stop' };
    var withToken = !!target.token;
    var auth;
    if (withToken) {
      headers['X-AAE-Trip-Token'] = target.token;
      auth = Promise.resolve(true);
    } else {
      body.bookingId = target.bookingId;
      auth = bearer().then(function (token) {
        if (!token) return false;
        headers.Authorization = 'Bearer ' + token;
        return true;
      });
    }
    return auth.then(function (signed) {
      if (!signed) return false;
      return fetch(SHARE_URL, { method: 'POST', keepalive: true, headers: headers, body: JSON.stringify(body) }).then(function (response) {
        if (response.ok) return true;
        return withToken ? SERVER_ENDED.indexOf(response.status) >= 0 : (response.status === 403 || response.status === 404);
      });
    }).catch(function () { return false; });
  }

  // Tries until the server confirms (STOP_RETRY_MS), unless a new start for the
  // job cancels it. Resolves true or false; never rejects.
  function stopOnServer(target) {
    var attempt = 0;
    function next() {
      var wait = STOP_RETRY_MS[attempt];
      var last = attempt === STOP_RETRY_MS.length - 1;
      attempt += 1;
      var delay = wait > 0 ? new Promise(function (resolve) { setTimeout(resolve, wait); }) : Promise.resolve();
      return delay
        .then(function () { return target.cancelled ? false : stopOnce(target); })
        .then(function (done) { return done || last || target.cancelled ? done : next(); });
    }
    return next();
  }

  // The Easer's Stop sharing: "stopped" only once the server says so; otherwise
  // the row says it did not stop, with Stop sharing to try again.
  function confirmStop(target) {
    unconfirmedStops[target.bookingId] = target;
    writeMarker(target.bookingId, true);
    return stopOnServer(target).then(function (done) {
      if (unconfirmedStops[target.bookingId] !== target) return done;
      if (!done) {
        notices[target.bookingId] = { kind: 'error', text: COPY.stopFailed, action: 'stop' };
        notify({ type: 'notice', bookingId: target.bookingId, text: COPY.stopFailed, tone: 'error' });
        return false;
      }
      delete unconfirmedStops[target.bookingId];
      var marker = readMarker();
      if (marker && marker.bookingId === target.bookingId) removeMarker();
      if (pref.activeShare && pref.activeShare.bookingId === target.bookingId) pref.activeShare = null;
      notices[target.bookingId] = { kind: 'stopped', text: COPY.stopped, action: 'share' };
      notify({ type: 'notice', bookingId: target.bookingId, text: COPY.stopped, tone: 'info' });
      return true;
    });
  }

  function retryStop(bookingId) {
    var target = unconfirmedStops[bookingId] || { bookingId: bookingId, token: null };
    notices[bookingId] = { kind: 'pending', text: COPY.stopping, action: null };
    notify();
    return confirmStop(target);
  }

  // stop('user') is the Easer's tap: this device stops collecting at once, and
  // the row says stopped once the server confirms.
  // stop('arrived', { server: false }): the check-in already ended it on the server.
  function stop(reason, options) {
    options = options || {};
    var s = session;
    if (options.bookingId && s && s.bookingId !== options.bookingId) return Promise.resolve(false);
    if (!s) {
      if (reason === 'arrived' || reason === 'signed_out') nativeStop(options.bookingId || null);
      return Promise.resolve(false);
    }
    var tellServer = options.server !== false && reason !== 'arrived';
    if (reason === 'user' && tellServer) {
      var target = { bookingId: s.bookingId, token: s.token };
      endLocal('stopping', { notice: { kind: 'pending', text: COPY.stopping, action: null } });
      return confirmStop(target);
    }
    var told = tellServer ? stopOnServer(s) : Promise.resolve(true);
    endLocal(reason);
    return told.then(function () { return true; });
  }

  // ── Bookings from a fresh load ────────────────────────────────────────────
  function findBooking(list, bookingId) {
    for (var i = 0; i < list.length; i += 1) {
      if (list[i] && list[i].id === bookingId) return list[i];
    }
    return null;
  }

  function permissionGranted() {
    try {
      if (!navigator.permissions || typeof navigator.permissions.query !== 'function') return Promise.resolve(false);
      return navigator.permissions.query({ name: 'geolocation' })
        .then(function (status) { return !!status && status.state === 'granted'; })
        .catch(function () { return false; });
    } catch (e) {
      return Promise.resolve(false);
    }
  }

  function reconcile(list) {
    if (!pref.available) return;
    var s = session;
    if (s) {
      var current = findBooking(list, s.bookingId);
      if (!current || PAST_EN_ROUTE.indexOf(current.status) >= 0 || current._crew_role === 'helper') endLocal('job_changed');
      else if (s.mode === 'native') checkNative(s);
      return;
    }
    var share = pref.activeShare;
    var marker = readMarker();
    if (marker && marker.stopping) {
      // A Stop sharing the server has not confirmed: still being tried here, or
      // from before this load (tried again while the server still has the share).
      if (unconfirmedStops[marker.bookingId]) return;
      if (share && share.bookingId === marker.bookingId) retryStop(marker.bookingId);
      else removeMarker();
      return;
    }
    if (!share) {
      if (marker) removeMarker();
      return;
    }
    var booking = findBooking(list, share.bookingId);
    if (!booking || booking.status !== 'en_route' || booking._crew_role === 'helper') return;
    if (resumeTried[share.bookingId] || pendingStarts[share.bookingId]) return;
    resumeTried[share.bookingId] = true;
    var native = plugin();
    if (native) {
      Promise.resolve().then(function () { return native.status(); }).then(function (status) {
        if (session) return null;
        if (status && status.active && status.bookingId === share.bookingId) return adoptNative(share.bookingId, status);
        if (marker && marker.bookingId === share.bookingId) return start(share.bookingId);
        return null;
      }).catch(function () { /* no resume */ });
      return;
    }
    if (!canWatchHere() || !marker || marker.bookingId !== share.bookingId) return;
    permissionGranted().then(function (granted) {
      if (granted && !session) start(share.bookingId);
    });
  }

  function sync(bookings) {
    lastBookings = Array.isArray(bookings) ? bookings : [];
    if (!ready || !pref.loaded) return;
    reconcile(lastBookings);
  }

  // ── Consent ───────────────────────────────────────────────────────────────
  function setConsent(enabled) {
    return bearer().then(function (token) {
      if (!token) return { ok: false, error: COPY.notSaved };
      return fetch(CONSENT_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({ enabled: !!enabled, client: client() }),
      }).then(function (response) {
        return readJson(response).then(function (data) {
          if (!response.ok || !data || data.ok !== true) {
            if (response.status === 409) {
              applyPreference(null);
              notify();
            }
            return { ok: false, error: (data && data.error) || COPY.notSaved };
          }
          applyPreference(data);
          if (pref.choice !== 'on') {
            if (session) endLocal('consent_off');
            else nativeStop(null);
          }
          notify();
          return { ok: true, choice: pref.choice, message: pref.choice === 'on' ? COPY.profile.on : COPY.profile.off };
        });
      });
    }).catch(function () {
      return { ok: false, error: COPY.notSaved };
    });
  }

  function choose(bookingId, share) {
    return setConsent(share).then(function (result) {
      if (result.ok && share && bookingId) start(bookingId);
      return result;
    });
  }

  // ── What the Easer sees ───────────────────────────────────────────────────
  function sheetText() {
    var lines = COPY.sheetLines(hoursText(pref.maxMinutes));
    lines.push(plugin() ? COPY.sheetAndroid : COPY.sheetWeb);
    return { title: COPY.sheetTitle, lines: lines, footnote: COPY.sheetFootnote, share: COPY.share, dontShare: COPY.dontShare };
  }

  function renderSheet(box, bookingId, options) {
    if (!box) return;
    options = options || {};
    var text = sheetText();
    box.replaceChildren();
    var title = document.createElement('div');
    title.className = 'sheet-title';
    title.id = 'en-route-sheet-title';
    title.textContent = text.title;
    var body = document.createElement('div');
    body.className = 'sheet-body';
    text.lines.forEach(function (line) {
      var p = document.createElement('p');
      p.style.margin = '0 0 0.5rem';
      p.textContent = line;
      body.appendChild(p);
    });
    var foot = document.createElement('p');
    foot.style.margin = '0';
    foot.style.fontSize = '0.8rem';
    foot.textContent = text.footnote;
    body.appendChild(foot);
    var actions = document.createElement('div');
    actions.className = 'sheet-actions';
    var yes = document.createElement('button');
    yes.type = 'button';
    yes.className = 'sheet-btn-primary';
    yes.id = 'en-route-sheet-share';
    yes.textContent = text.share;
    var no = document.createElement('button');
    no.type = 'button';
    no.className = 'sheet-btn-cancel';
    no.id = 'en-route-sheet-skip';
    no.textContent = text.dontShare;
    var status = document.createElement('div');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    status.style.cssText = 'display:none;font-size:0.8rem;margin-top:0.6rem;text-align:center';
    actions.append(yes, no);
    box.append(title, body, actions, status);

    function decide(share) {
      yes.disabled = true;
      no.disabled = true;
      status.textContent = COPY.saving;
      status.style.color = '';
      status.style.display = 'block';
      choose(bookingId, share).then(function (result) {
        yes.disabled = false;
        no.disabled = false;
        if (!result.ok) {
          status.textContent = result.error;
          status.style.color = '#b91c1c';
          return;
        }
        status.style.display = 'none';
        if (typeof options.close === 'function') options.close();
      });
    }
    yes.addEventListener('click', function () { decide(true); });
    no.addEventListener('click', function () { decide(false); });
  }

  function makeButton(label, primary, onClick, ariaLabel) {
    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn er-share-btn';
    button.textContent = label;
    if (ariaLabel) button.setAttribute('aria-label', ariaLabel);
    button.style.cssText = primary
      ? 'min-height:44px;border-radius:12px;font-weight:600;font-size:0.9rem;background:var(--pro-teal,#00BFFF);border:1px solid var(--pro-teal,#00BFFF);color:#04222c;cursor:pointer'
      : 'min-height:44px;border-radius:12px;font-weight:600;font-size:0.9rem;background:transparent;border:1px solid var(--pro-border-md,#cbd5e1);color:var(--pro-text,#0d1117);cursor:pointer';
    button.addEventListener('click', function () {
      button.disabled = true;
      onClick();
    });
    return button;
  }

  function shareTapped(bookingId) {
    delete notices[bookingId];
    if (pref.choice === 'on') start(bookingId);
    else if (cfg.openSheet) {
      notify();
      cfg.openSheet(bookingId);
    }
  }

  function paint(row) {
    var el = row.el;
    var booking = row.booking || {};
    el.replaceChildren();
    el.style.display = 'none';
    var here = mode();
    if (!pref.available || !here || !booking.id || booking.status !== 'en_route' || booking._crew_role === 'helper') return;
    var line = null;
    var button = null;
    var notice = notices[booking.id] || null;
    if (session && session.bookingId === booking.id) {
      line = session.status === 'sharing' ? (here === 'native' ? COPY.sharingAndroid : COPY.sharingWeb) : COPY.starting;
      button = makeButton(COPY.stopSharing, false, function () { stop('user', { server: true, bookingId: booking.id }); }, COPY.stopSharingLabel);
    } else if (notice && notice.kind === 'pending') {
      line = notice.text;
    } else if (notice && notice.action === 'stop') {
      line = notice.text;
      button = makeButton(COPY.stopSharing, false, function () { retryStop(booking.id); }, COPY.stopSharingLabel);
    } else if (unstartable[booking.id]) {
      if (!notice) return;
      line = notice.text;
    } else {
      if (notice) line = notice.text;
      if (notice && notice.action === 'settings') button = makeButton(COPY.openSettings, false, openSettings);
      else if (pref.choice === 'on' || cfg.openSheet) button = makeButton(COPY.share, true, function () { shareTapped(booking.id); });
      if (!line && !button) return;
    }
    var wrap = document.createElement('div');
    wrap.className = 'er-share';
    wrap.style.cssText = 'display:grid;gap:0.4rem;padding:0.6rem 0.75rem;border:1px solid var(--pro-border,#e2e8f0);border-radius:12px';
    if (line) {
      var text = document.createElement('div');
      text.className = 'er-share-line';
      text.setAttribute('role', 'status');
      text.style.cssText = 'font-size:0.8rem;line-height:1.45;color:var(--pro-soft,#374151)';
      text.textContent = line;
      wrap.appendChild(text);
    }
    if (button) wrap.appendChild(button);
    el.appendChild(wrap);
    el.style.display = '';
  }

  function renderRow(container, booking) {
    if (!container) return;
    var row = null;
    for (var i = 0; i < rows.length; i += 1) {
      if (rows[i].el === container) row = rows[i];
    }
    if (!row) {
      row = { el: container, booking: booking || null };
      rows.push(row);
    } else {
      row.booking = booking || null;
    }
    paint(row);
  }

  window.AAEEnRouteShare = {
    init: init,
    afterEnRoute: afterEnRoute,
    start: start,
    stop: stop,
    sync: sync,
    state: state,
    renderRow: renderRow,
    renderSheet: renderSheet,
    sheetText: sheetText,
    setConsent: setConsent,
    choose: choose,
    copy: COPY,
    _shouldPost: _shouldPost,
  };
})();

package com.assembleatease.easer;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Notification;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.location.Location;
import android.location.LocationManager;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.SystemClock;
import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.core.app.NotificationChannelCompat;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.app.ServiceCompat;
import androidx.core.content.ContextCompat;
import androidx.core.location.LocationManagerCompat;
import com.google.android.gms.location.FusedLocationProviderClient;
import com.google.android.gms.location.LocationAvailability;
import com.google.android.gms.location.LocationCallback;
import com.google.android.gms.location.LocationRequest;
import com.google.android.gms.location.LocationResult;
import com.google.android.gms.location.LocationServices;
import com.google.android.gms.location.Priority;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Location sharing on the way to a job (optional for the Easer; owner, 2026-12-22).
 *
 * A foreground service of type location. EnRouteSharePlugin starts it only from
 * the on-screen app, right after the Easer chose to share on On My Way, so the
 * phone treats it as foreground location: no ACCESS_BACKGROUND_LOCATION.
 *
 * - Every rule (how often, how far, how precise, when it ends) arrives in the
 *   start intent. The server owns them (api/_en-route-location.js) and
 *   assets/js/en-route-share.js passes them on, with every word of the
 *   notification. This file holds no rule and no copy of its own.
 * - The post rule is the same as _shouldPost in en-route-share.js.
 * - The trip token and the last posted point live in memory only: no
 *   SharedPreferences, no files, never a list of points. If the process dies,
 *   the share ends here; START_NOT_STICKY means the system never restarts it.
 * - It ends on: Stop sharing in the notification, stop() from the page,
 *   the server's 401, 403, 404 or 410 (Arrived, cancelled, reassigned, the time
 *   limit, sharing turned off), the time limit here, lost permission, or
 *   Location turned off on the phone. Stop sharing and Location turned off
 *   stop collecting at once, then tell the server, trying again on failure.
 * - It never logs a position or the token.
 */
public class EnRouteShareService extends Service {

    static final String ACTION_START = "com.assembleatease.easer.enroute.START";
    static final String ACTION_STOP = "com.assembleatease.easer.enroute.STOP";
    static final String ACTION_USER_STOP = "com.assembleatease.easer.enroute.USER_STOP";

    static final String EXTRA_BOOKING_ID = "bookingId";
    static final String EXTRA_POST_URL = "postUrl";
    static final String EXTRA_TOKEN = "token";
    static final String EXTRA_EXPIRES_AT = "expiresAt";
    static final String EXTRA_MIN_INTERVAL_MS = "minIntervalMs";
    static final String EXTRA_MIN_MOVE_M = "minMoveM";
    static final String EXTRA_HEARTBEAT_MS = "heartbeatMs";
    static final String EXTRA_MAX_ACCURACY_M = "maxAccuracyM";
    static final String EXTRA_CHANNEL_NAME = "channelName";
    static final String EXTRA_CHANNEL_DESCRIPTION = "channelDescription";
    static final String EXTRA_TITLE = "title";
    static final String EXTRA_TEXT = "text";
    static final String EXTRA_STOP_LABEL = "stopLabel";

    static final String CHANNEL_ID = "en_route_share";
    // status().endReason after the service ended because Location was turned off
    // (NATIVE_LOCATION_OFF in en-route-share.js).
    static final String END_LOCATION_OFF = "location_off";
    private static final int NOTIFICATION_ID = 4401;
    // How often the phone is asked for a position. Not a post rule: the
    // server's rules decide which positions are sent.
    private static final long SAMPLE_INTERVAL_MS = 15000L;
    private static final long SAMPLE_MIN_INTERVAL_MS = 5000L;
    private static final int HTTP_TIMEOUT_MS = 15000;
    private static final long USER_STOP_WAIT_MS = 10000L;
    private static final int STOP_ATTEMPTS = 3;
    private static final long STOP_RETRY_MS = 2000L;
    private static final int NO_REPLY = -1;

    /** What EnRouteSharePlugin.status() reads. Never a coordinate or the token. */
    static final class Snapshot {
        static final Snapshot IDLE = new Snapshot(false, null, 0L, 0L, 0L, 0);

        final boolean active;
        final String bookingId;
        final long expiresAt;
        final long lastPostAt;
        final long lastStoredAt;
        final int lastHttpStatus;

        Snapshot(boolean active, String bookingId, long expiresAt, long lastPostAt, long lastStoredAt, int lastHttpStatus) {
            this.active = active;
            this.bookingId = bookingId;
            this.expiresAt = expiresAt;
            this.lastPostAt = lastPostAt;
            this.lastStoredAt = lastStoredAt;
            this.lastHttpStatus = lastHttpStatus;
        }
    }

    private static volatile Snapshot snapshot = Snapshot.IDLE;
    // Set by the plugin just before it starts the service, cleared once the
    // start is handled, so a stop() sent in between is never lost.
    private static volatile boolean startRequested = false;
    // Why the last share ended on this phone, when the page cannot know: null,
    // or END_LOCATION_OFF. Cleared by the next start.
    private static volatile String lastEndReason = null;

    static Snapshot snapshot() {
        return snapshot;
    }

    static String endReason() {
        return lastEndReason;
    }

    static boolean mayBeRunning() {
        return startRequested || snapshot.active;
    }

    static void markStartRequested() {
        startRequested = true;
    }

    static void clearStartRequested() {
        startRequested = false;
    }

    /** The one share this phone is running. Main thread only. */
    private static final class Trip {
        final String bookingId;
        final String postUrl;
        final String token;
        final long expiresAt;
        final long minIntervalMs;
        final double minMoveM;
        final long heartbeatMs;
        final double maxAccuracyM;

        // The last point the server took: one point, never a list.
        boolean hasLast = false;
        double lastLat = Double.NaN;
        double lastLng = Double.NaN;
        long lastAt = 0L;

        boolean inFlight = false;
        boolean stopping = false;
        long retryAt = 0L;
        long lastPostAt = 0L;
        long lastStoredAt = 0L;
        int lastHttpStatus = 0;

        Trip(String bookingId, String postUrl, String token, long expiresAt, long minIntervalMs, double minMoveM, long heartbeatMs, double maxAccuracyM) {
            this.bookingId = bookingId;
            this.postUrl = postUrl;
            this.token = token;
            this.expiresAt = expiresAt;
            this.minIntervalMs = minIntervalMs;
            this.minMoveM = minMoveM;
            this.heartbeatMs = heartbeatMs;
            this.maxAccuracyM = maxAccuracyM;
        }
    }

    private static final class Reply {
        final int status;
        final boolean stored;

        Reply(int status, boolean stored) {
            this.status = status;
            this.stored = stored;
        }
    }

    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Runnable timeLimit = this::end;
    private ExecutorService poster;
    private FusedLocationProviderClient fused;
    private LocationCallback callback;
    private boolean updatesRequested = false;
    private Trip trip;
    private int latestStartId = 0;

    @Override
    public void onCreate() {
        super.onCreate();
        poster = Executors.newSingleThreadExecutor();
        fused = LocationServices.getFusedLocationProviderClient(this);
        callback = new LocationCallback() {
            @Override
            public void onLocationResult(@NonNull LocationResult result) {
                Location location = result.getLastLocation();
                if (location != null) onFix(location);
            }

            @Override
            public void onLocationAvailability(@NonNull LocationAvailability availability) {
                // Location turned off mid-trip: no position can come, so sharing ends here.
                if (!availability.isLocationAvailable() && !locationEnabled()) locationTurnedOff();
            }
        };
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(@Nullable Intent intent, int flags, int startId) {
        latestStartId = startId;
        String action = intent == null ? null : intent.getAction();
        if (ACTION_START.equals(action)) {
            clearStartRequested();
            begin(intent);
        } else if (ACTION_USER_STOP.equals(action)) {
            userStop();
        } else {
            end();
        }
        return START_NOT_STICKY;
    }

    // --- Start ---
    private void begin(Intent intent) {
        lastEndReason = null;
        // startForegroundService() requires startForeground() first, every time.
        try {
            createChannel(intent.getStringExtra(EXTRA_CHANNEL_NAME), intent.getStringExtra(EXTRA_CHANNEL_DESCRIPTION));
            Notification notification = buildNotification(
                intent.getStringExtra(EXTRA_TITLE),
                intent.getStringExtra(EXTRA_TEXT),
                intent.getStringExtra(EXTRA_STOP_LABEL)
            );
            ServiceCompat.startForeground(this, NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION);
        } catch (RuntimeException e) {
            // A permission lost after the plugin checked it (SecurityException), or
            // a start the system no longer allows.
            end();
            return;
        }

        Trip next = tripFrom(intent);
        if (next == null || !hasLocationPermission()) {
            end();
            return;
        }
        trip = next;
        handler.removeCallbacks(timeLimit);
        handler.postDelayed(timeLimit, Math.max(0L, next.expiresAt - System.currentTimeMillis()));
        publish();
        if (!requestUpdates(next)) end();
    }

    @Nullable
    private static Trip tripFrom(Intent intent) {
        String bookingId = intent.getStringExtra(EXTRA_BOOKING_ID);
        String postUrl = intent.getStringExtra(EXTRA_POST_URL);
        String token = intent.getStringExtra(EXTRA_TOKEN);
        long expiresAt = intent.getLongExtra(EXTRA_EXPIRES_AT, 0L);
        long minIntervalMs = intent.getLongExtra(EXTRA_MIN_INTERVAL_MS, 0L);
        double minMoveM = intent.getDoubleExtra(EXTRA_MIN_MOVE_M, Double.NaN);
        long heartbeatMs = intent.getLongExtra(EXTRA_HEARTBEAT_MS, 0L);
        double maxAccuracyM = intent.getDoubleExtra(EXTRA_MAX_ACCURACY_M, Double.NaN);
        if (bookingId == null || bookingId.isEmpty()) return null;
        if (!EnRouteSharePlugin.POST_URL.equals(postUrl)) return null;
        if (token == null || token.isEmpty()) return null;
        if (expiresAt <= System.currentTimeMillis()) return null;
        if (minIntervalMs <= 0L || heartbeatMs <= 0L || !(minMoveM > 0) || !(maxAccuracyM > 0)) return null;
        return new Trip(bookingId, postUrl, token, expiresAt, minIntervalMs, minMoveM, heartbeatMs, maxAccuracyM);
    }

    private boolean hasLocationPermission() {
        return ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED;
    }

    private boolean locationEnabled() {
        LocationManager manager = (LocationManager) getSystemService(Context.LOCATION_SERVICE);
        return manager != null && LocationManagerCompat.isLocationEnabled(manager);
    }

    @SuppressLint("MissingPermission")
    private boolean requestUpdates(final Trip t) {
        if (!hasLocationPermission()) return false;
        if (updatesRequested) return true;
        LocationRequest request = new LocationRequest.Builder(Priority.PRIORITY_HIGH_ACCURACY, SAMPLE_INTERVAL_MS)
            .setMinUpdateIntervalMillis(SAMPLE_MIN_INTERVAL_MS)
            .build();
        try {
            fused
                .requestLocationUpdates(request, callback, Looper.getMainLooper())
                .addOnFailureListener(error -> {
                    updatesRequested = false;
                    if (trip == t) end();
                });
            updatesRequested = true;
            return true;
        } catch (SecurityException e) {
            return false;
        }
    }

    private void removeUpdates() {
        if (!updatesRequested) return;
        updatesRequested = false;
        try {
            fused.removeLocationUpdates(callback);
        } catch (RuntimeException e) {
            // Already removed.
        }
    }

    // --- Notification (every word comes from en-route-share.js) ---
    private void createChannel(String name, String description) {
        NotificationChannelCompat.Builder channel = new NotificationChannelCompat.Builder(CHANNEL_ID, NotificationManagerCompat.IMPORTANCE_LOW)
            .setName(name == null ? "" : name)
            .setShowBadge(false);
        if (description != null) channel.setDescription(description);
        NotificationManagerCompat.from(this).createNotificationChannel(channel.build());
    }

    private Notification buildNotification(String title, String text, String stopLabel) {
        int immutable = PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT;
        Intent stop = new Intent(this, EnRouteShareService.class).setAction(ACTION_USER_STOP);
        PendingIntent stopIntent = PendingIntent.getService(this, 1, stop, immutable);
        NotificationCompat.Builder builder = new NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_aae)
            .setColor(ContextCompat.getColor(this, R.color.aae_brand))
            .setContentTitle(title)
            .setContentText(text)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setCategory(NotificationCompat.CATEGORY_LOCATION_SHARING)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .addAction(0, stopLabel, stopIntent);
        Intent open = getPackageManager().getLaunchIntentForPackage(getPackageName());
        if (open != null) builder.setContentIntent(PendingIntent.getActivity(this, 0, open, immutable));
        return builder.build();
    }

    // --- Positions ---
    private void onFix(Location location) {
        Trip t = trip;
        if (t == null || t.stopping) return;
        if (System.currentTimeMillis() >= t.expiresAt) {
            end();
            return;
        }
        if (!location.hasAccuracy()) return;
        double lat = location.getLatitude();
        double lng = location.getLongitude();
        double accuracy = location.getAccuracy();
        if (!isFinite(lat) || !isFinite(lng) || !isFinite(accuracy)) return;
        long now = SystemClock.elapsedRealtime();
        if (t.inFlight || now < t.retryAt) return;
        if (!shouldPost(t, lat, lng, accuracy, now)) return;
        long fixAgeSeconds = Math.max(0L, Math.round((SystemClock.elapsedRealtimeNanos() - location.getElapsedRealtimeNanos()) / 1e9));
        post(t, lat, lng, accuracy, fixAgeSeconds, now);
    }

    // The same rule as _shouldPost in assets/js/en-route-share.js.
    private static boolean shouldPost(Trip t, double lat, double lng, double accuracy, long now) {
        if (!(accuracy <= t.maxAccuracyM)) return false;
        if (!t.hasLast) return true;
        long elapsed = now - t.lastAt;
        if (elapsed >= t.heartbeatMs) return true;
        if (elapsed < t.minIntervalMs) return false;
        if (!isFinite(t.lastLat) || !isFinite(t.lastLng)) return false;
        return metresBetween(t.lastLat, t.lastLng, lat, lng) >= t.minMoveM;
    }

    private static double metresBetween(double lat1, double lng1, double lat2, double lng2) {
        double rad = Math.PI / 180;
        double dLat = (lat2 - lat1) * rad;
        double dLng = (lng2 - lng1) * rad;
        double h = Math.sin(dLat / 2) * Math.sin(dLat / 2)
            + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
        return 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(h)));
    }

    private static boolean isFinite(double value) {
        return !Double.isNaN(value) && !Double.isInfinite(value);
    }

    private void post(final Trip t, final double lat, final double lng, double accuracy, long fixAgeSeconds, final long at) {
        final String body;
        try {
            JSONObject point = new JSONObject();
            point.put("action", "point");
            point.put("lat", lat);
            point.put("lng", lng);
            point.put("accuracy", accuracy);
            point.put("fixAgeSeconds", fixAgeSeconds);
            point.put("client", "android");
            body = point.toString();
        } catch (JSONException e) {
            return;
        }
        t.inFlight = true;
        try {
            poster.execute(() -> {
                final Reply reply = send(t.postUrl, t.token, body);
                handler.post(() -> afterPost(t, reply, lat, lng, at));
            });
        } catch (RuntimeException e) {
            t.inFlight = false;
        }
    }

    private void afterPost(Trip t, Reply reply, double lat, double lng, long at) {
        t.inFlight = false;
        if (trip != t || t.stopping) return;
        if (reply.status == NO_REPLY) {
            // Offline or timed out: nothing is queued; a later position is sent instead.
            t.retryAt = SystemClock.elapsedRealtime() + t.minIntervalMs;
            return;
        }
        t.lastHttpStatus = reply.status;
        if (reply.status >= 200 && reply.status < 300) {
            t.hasLast = true;
            t.lastLat = lat;
            t.lastLng = lng;
            t.lastAt = at;
            t.lastPostAt = System.currentTimeMillis();
            if (reply.stored) t.lastStoredAt = t.lastPostAt;
            publish();
            return;
        }
        if (reply.status == 401 || reply.status == 403 || reply.status == 404 || reply.status == 410) {
            // The server ended the share: Arrived, cancelled, reassigned, the
            // time limit, sharing turned off, or a newer start elsewhere.
            end();
            return;
        }
        if (reply.status == 429) {
            // Counts as posted, so the next one waits a full interval.
            if (!t.hasLast) {
                t.lastLat = lat;
                t.lastLng = lng;
            }
            t.hasLast = true;
            t.lastAt = at;
            publish();
            return;
        }
        t.retryAt = SystemClock.elapsedRealtime() + t.minIntervalMs;
        publish();
    }

    // Runs on the poster thread. Never logs the body, the token or the reply.
    private static Reply send(String postUrl, String token, String body) {
        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection) new URL(postUrl).openConnection();
            connection.setRequestMethod("POST");
            connection.setConnectTimeout(HTTP_TIMEOUT_MS);
            connection.setReadTimeout(HTTP_TIMEOUT_MS);
            connection.setInstanceFollowRedirects(false);
            connection.setUseCaches(false);
            connection.setDoOutput(true);
            connection.setRequestProperty("Content-Type", "application/json");
            connection.setRequestProperty("Accept", "application/json");
            connection.setRequestProperty("X-AAE-Trip-Token", token);
            byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
            connection.setFixedLengthStreamingMode(bytes.length);
            try (OutputStream out = connection.getOutputStream()) {
                out.write(bytes);
            }
            int status = connection.getResponseCode();
            return new Reply(status, status >= 200 && status < 300 && storedIn(connection));
        } catch (IOException | RuntimeException e) {
            return new Reply(NO_REPLY, false);
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private static boolean storedIn(HttpURLConnection connection) {
        try (InputStream in = connection.getInputStream()) {
            ByteArrayOutputStream buffer = new ByteArrayOutputStream();
            byte[] chunk = new byte[1024];
            int read;
            while ((read = in.read(chunk)) != -1 && buffer.size() < 8192) {
                buffer.write(chunk, 0, read);
            }
            JSONObject reply = new JSONObject(new String(buffer.toByteArray(), StandardCharsets.UTF_8));
            return reply.optBoolean("stored", false);
        } catch (IOException | JSONException | RuntimeException e) {
            return false;
        }
    }

    // --- Stop ---
    // Stop sharing in the notification.
    private void userStop() {
        final Trip t = trip;
        if (t == null) {
            end();
            return;
        }
        stopAndTell(t, null);
    }

    private void locationTurnedOff() {
        Trip t = trip;
        if (t == null || t.stopping) return;
        stopAndTell(t, END_LOCATION_OFF);
    }

    // Collecting stops and the notification goes at once; then the server is
    // told, up to STOP_ATTEMPTS times. The page and the server's sweep end a
    // share whose stop never arrived.
    private void stopAndTell(final Trip t, @Nullable String reason) {
        if (t.stopping) return;
        t.stopping = true;
        lastEndReason = reason;
        removeUpdates();
        snapshot = Snapshot.IDLE;
        handler.removeCallbacks(timeLimit);
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE);
        final Runnable finish = () -> {
            if (trip == t) end();
        };
        handler.postDelayed(finish, USER_STOP_WAIT_MS);
        try {
            poster.execute(() -> {
                for (int attempt = 0; attempt < STOP_ATTEMPTS; attempt += 1) {
                    if (attempt > 0) SystemClock.sleep(STOP_RETRY_MS);
                    Reply reply = send(t.postUrl, t.token, "{\"action\":\"stop\"}");
                    if (stopConfirmed(reply.status)) break;
                }
                handler.post(finish);
            });
        } catch (RuntimeException e) {
            end();
        }
    }

    // The server took the stop, or has no share for this token any more.
    private static boolean stopConfirmed(int status) {
        return (status >= 200 && status < 300) || status == 401 || status == 403 || status == 404 || status == 410;
    }

    private void end() {
        trip = null;
        handler.removeCallbacksAndMessages(null);
        removeUpdates();
        snapshot = Snapshot.IDLE;
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE);
        // Only if no newer start is on its way.
        stopSelf(latestStartId);
    }

    private void publish() {
        Trip t = trip;
        snapshot = t == null || t.stopping
            ? Snapshot.IDLE
            : new Snapshot(true, t.bookingId, t.expiresAt, t.lastPostAt, t.lastStoredAt, t.lastHttpStatus);
    }

    @Override
    public void onDestroy() {
        trip = null;
        handler.removeCallbacksAndMessages(null);
        removeUpdates();
        snapshot = Snapshot.IDLE;
        if (poster != null) poster.shutdown();
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE);
        super.onDestroy();
    }
}

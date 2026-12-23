package com.assembleatease.easer;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.location.LocationManager;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import androidx.core.app.NotificationChannelCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;
import androidx.core.location.LocationManagerCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.util.regex.Pattern;
import org.json.JSONObject;

/**
 * window.Capacitor.Plugins.EnRouteShare, called only by assets/js/en-route-share.js
 * on the www.assembleatease.com pages the app loads.
 *
 * start({ bookingId, postUrl, token, expiresAt, minIntervalMs, minMoveM,
 *         heartbeatMs, maxAccuracyM, channelName, channelDescription, title,
 *         text, stopLabel })   starts EnRouteShareService. Rejects with
 *                              INVALID_OPTIONS, PERMISSION_DENIED,
 *                              PRECISE_DENIED (approximate location only),
 *                              NOTIFICATIONS_OFF (the sharing notification
 *                              could not be shown), LOCATION_OFF or
 *                              START_FAILED.
 * stop()                       ends it on this phone.
 * status()                     { active, bookingId, expiresAt, lastPostAt,
 *                                lastStoredAt, lastHttpStatus, endReason },
 *                                never a coordinate or the token. endReason
 *                                is "location_off" after the service ended
 *                                because Location was turned off.
 * openSettings()               this app's page in Settings.
 *
 * The page passes the server's rules and every word of the notification; this
 * plugin checks them and holds none of its own. Reject messages are for
 * developers: the page shows its own words for each code. Only the post URL is
 * pinned here, so no page can point the trip token anywhere else.
 */
@CapacitorPlugin(
    name = "EnRouteShare",
    permissions = {
        @Permission(alias = "location", strings = { Manifest.permission.ACCESS_COARSE_LOCATION, Manifest.permission.ACCESS_FINE_LOCATION }),
        @Permission(alias = "notifications", strings = { Manifest.permission.POST_NOTIFICATIONS })
    }
)
public class EnRouteSharePlugin extends Plugin {

    static final String POST_URL = "https://www.assembleatease.com/api/booking/en-route-location";
    // A ceiling, not the rule: the server's EN_ROUTE_SHARE_MAX_MS (api/_en-route-location.js)
    // sets endsAt, and scripts/test-native-app.mjs holds the two equal. A later
    // expiresAt is cut back to this, so a page can never run sharing longer.
    static final long MAX_SHARE_MS = 2L * 60L * 60L * 1000L;
    static final long CLOCK_SLACK_MS = 60L * 1000L;
    private static final Pattern TOKEN = Pattern.compile("^[A-Za-z0-9_-]{20,256}$");
    private static final Pattern BOOKING_ID = Pattern.compile("^[A-Za-z0-9-]{1,64}$");
    private static final String LOCATION = "location";
    private static final String NOTIFICATIONS = "notifications";

    @PluginMethod
    public void start(PluginCall call) {
        if (startIntent(call) == null) {
            call.reject("Invalid start options.", "INVALID_OPTIONS");
            return;
        }
        if (getPermissionState(LOCATION) != PermissionState.GRANTED) {
            requestPermissionForAlias(LOCATION, call, "afterLocationPermission");
            return;
        }
        launch(call, false);
    }

    @PermissionCallback
    private void afterLocationPermission(PluginCall call) {
        if (call == null) return;
        if (getPermissionState(LOCATION) != PermissionState.GRANTED) {
            // Approximate location only: the page asks for precise in Settings.
            if (approximateOnly(getContext())) {
                call.reject("Precise location permission not granted.", "PRECISE_DENIED");
            } else {
                call.reject("Fine location permission not granted.", "PERMISSION_DENIED");
            }
            return;
        }
        launch(call, false);
    }

    @PermissionCallback
    private void afterNotificationPermission(PluginCall call) {
        if (call == null) return;
        launch(call, true);
    }

    private static boolean approximateOnly(Context context) {
        return ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED
            && ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED;
    }

    // The sharing notification can be shown: notifications on for the app and
    // its channel not turned off. It is the Easer's way to see and stop sharing.
    static boolean notificationsOn(Context context) {
        NotificationManagerCompat manager = NotificationManagerCompat.from(context);
        if (!manager.areNotificationsEnabled()) return false;
        NotificationChannelCompat channel = manager.getNotificationChannelCompat(EnRouteShareService.CHANNEL_ID);
        return channel == null || channel.getImportance() != NotificationManagerCompat.IMPORTANCE_NONE;
    }

    private void launch(PluginCall call, boolean askedForNotifications) {
        // Checked again: the permission dialog may have been open a while.
        Intent intent = startIntent(call);
        if (intent == null) {
            call.reject("Invalid start options.", "INVALID_OPTIONS");
            return;
        }
        Context context = getContext();
        LocationManager locationManager = (LocationManager) context.getSystemService(Context.LOCATION_SERVICE);
        if (locationManager == null || !LocationManagerCompat.isLocationEnabled(locationManager)) {
            call.reject("Location services are off.", "LOCATION_OFF");
            return;
        }
        if (!notificationsOn(context)) {
            // Android 13 and later ask once, with the Easer's tap.
            if (!askedForNotifications && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                && getPermissionState(NOTIFICATIONS) != PermissionState.GRANTED) {
                requestPermissionForAlias(NOTIFICATIONS, call, "afterNotificationPermission");
                return;
            }
            call.reject("Notifications are off.", "NOTIFICATIONS_OFF");
            return;
        }
        EnRouteShareService.markStartRequested();
        try {
            ContextCompat.startForegroundService(context, intent);
        } catch (RuntimeException e) {
            EnRouteShareService.clearStartRequested();
            call.reject("Foreground service start refused.", "START_FAILED");
            return;
        }
        JSObject result = new JSObject();
        result.put("started", true);
        call.resolve(result);
    }

    @PluginMethod
    public void stop(PluginCall call) {
        Context context = getContext();
        if (EnRouteShareService.mayBeRunning()) {
            Intent intent = new Intent(context, EnRouteShareService.class).setAction(EnRouteShareService.ACTION_STOP);
            try {
                // Delivered after any start already sent, so it can never end a
                // service that has not reached the foreground yet.
                context.startService(intent);
            } catch (RuntimeException e) {
                context.stopService(new Intent(context, EnRouteShareService.class));
            }
        }
        JSObject result = new JSObject();
        result.put("stopped", true);
        call.resolve(result);
    }

    @PluginMethod
    public void status(PluginCall call) {
        EnRouteShareService.Snapshot snapshot = EnRouteShareService.snapshot();
        JSObject result = new JSObject();
        result.put("active", snapshot.active);
        result.put("bookingId", snapshot.bookingId == null ? JSONObject.NULL : snapshot.bookingId);
        result.put("expiresAt", snapshot.active ? (Object) snapshot.expiresAt : JSONObject.NULL);
        result.put("lastPostAt", snapshot.lastPostAt > 0L ? (Object) snapshot.lastPostAt : JSONObject.NULL);
        result.put("lastStoredAt", snapshot.lastStoredAt > 0L ? (Object) snapshot.lastStoredAt : JSONObject.NULL);
        result.put("lastHttpStatus", snapshot.lastHttpStatus > 0 ? (Object) snapshot.lastHttpStatus : JSONObject.NULL);
        String endReason = EnRouteShareService.endReason();
        result.put("endReason", snapshot.active || endReason == null ? JSONObject.NULL : endReason);
        call.resolve(result);
    }

    @PluginMethod
    public void openSettings(PluginCall call) {
        Context context = getContext();
        Intent intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", context.getPackageName(), null));
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            context.startActivity(intent);
        } catch (RuntimeException e) {
            call.reject("App settings unavailable.", "UNAVAILABLE");
            return;
        }
        call.resolve();
    }

    // The start intent, or null when any option is missing or out of range.
    private Intent startIntent(PluginCall call) {
        String bookingId = call.getString("bookingId");
        String postUrl = call.getString("postUrl");
        String token = call.getString("token");
        double expiresAt = number(call, "expiresAt");
        double minIntervalMs = number(call, "minIntervalMs");
        double minMoveM = number(call, "minMoveM");
        double heartbeatMs = number(call, "heartbeatMs");
        double maxAccuracyM = number(call, "maxAccuracyM");
        String channelName = call.getString("channelName");
        String channelDescription = call.getString("channelDescription");
        String title = call.getString("title");
        String text = call.getString("text");
        String stopLabel = call.getString("stopLabel");

        long now = System.currentTimeMillis();
        if (!POST_URL.equals(postUrl)) return null;
        if (token == null || !TOKEN.matcher(token).matches()) return null;
        if (bookingId == null || !BOOKING_ID.matcher(bookingId).matches()) return null;
        if (!(expiresAt > now)) return null;
        if (!(minIntervalMs > 0) || !(minMoveM > 0) || !(heartbeatMs > 0) || !(maxAccuracyM > 0)) return null;
        if (blank(channelName) || blank(channelDescription) || blank(title) || blank(text) || blank(stopLabel)) return null;
        long endsAt = (long) Math.min(expiresAt, (double) (now + MAX_SHARE_MS + CLOCK_SLACK_MS));

        return new Intent(getContext(), EnRouteShareService.class)
            .setAction(EnRouteShareService.ACTION_START)
            .putExtra(EnRouteShareService.EXTRA_BOOKING_ID, bookingId)
            .putExtra(EnRouteShareService.EXTRA_POST_URL, postUrl)
            .putExtra(EnRouteShareService.EXTRA_TOKEN, token)
            .putExtra(EnRouteShareService.EXTRA_EXPIRES_AT, endsAt)
            .putExtra(EnRouteShareService.EXTRA_MIN_INTERVAL_MS, (long) Math.ceil(minIntervalMs))
            .putExtra(EnRouteShareService.EXTRA_MIN_MOVE_M, minMoveM)
            .putExtra(EnRouteShareService.EXTRA_HEARTBEAT_MS, (long) Math.ceil(heartbeatMs))
            .putExtra(EnRouteShareService.EXTRA_MAX_ACCURACY_M, maxAccuracyM)
            .putExtra(EnRouteShareService.EXTRA_CHANNEL_NAME, channelName)
            .putExtra(EnRouteShareService.EXTRA_CHANNEL_DESCRIPTION, channelDescription)
            .putExtra(EnRouteShareService.EXTRA_TITLE, title)
            .putExtra(EnRouteShareService.EXTRA_TEXT, text)
            .putExtra(EnRouteShareService.EXTRA_STOP_LABEL, stopLabel);
    }

    // JSON numbers arrive as Integer, Long or Double; PluginCall.getLong() reads only Long.
    private static double number(PluginCall call, String name) {
        Object value = call.getData().opt(name);
        if (!(value instanceof Number)) return Double.NaN;
        double number = ((Number) value).doubleValue();
        return Double.isInfinite(number) ? Double.NaN : number;
    }

    private static boolean blank(String value) {
        return value == null || value.trim().isEmpty();
    }
}

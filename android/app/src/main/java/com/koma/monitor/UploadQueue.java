package com.koma.monitor;

import android.content.Context;
import android.location.Location;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.List;

final class UploadQueue {
    static final String HEARTBEAT = "/api/heartbeat", ACTIVITY = "/api/activity";
    private final KomaStore store;

    UploadQueue(Context context) {
        store = KomaStore.get(context);
    }

    int size() {
        return store.size();
    }

    // Snapshot rows before HTTP. An overlapping collection can replace a row with a
    // fresh id, so a late acknowledgement never deletes a newer version.
    static synchronized int drain(Context context) throws Exception {
        Prefs prefs = new Prefs(context);
        KomaStore store = KomaStore.get(context);
        Prefs.Target config = new Prefs.Target(prefs);
        String url = config.url, device = config.device, token = config.token, target = config.key;
        if (token.isEmpty() || !target.equals(prefs.currentUploadTarget())) return 0;
        int sent = 0;
        Exception failure = null;
        for (KomaStore.Request request : store.batch(target)) {
            if (!prefs.isServiceEnabled() || !target.equals(prefs.currentUploadTarget())
                    || Thread.currentThread().isInterrupted()) break;
            try {
                JSONObject body = new JSONObject(request.body);
                body.put("device_id", device);
                body.put("device_name", config.name);
                if (HEARTBEAT.equals(request.endpoint)) body.put("name", config.name);
                CloudClient.postQueued(url + request.endpoint, token, body);
                if (!store.ack(request, target)) continue;
                if (HEARTBEAT.equals(request.endpoint)) prefs.markHeartbeatSent(url, device);
                JSONArray segments = body.optJSONArray("segments");
                if (segments != null && segments.length() > 0) {
                    prefs.markActivitySent(url, device, segments.length(), System.currentTimeMillis());
                }
                sent++;
            } catch (Exception e) {
                store.failed(request, e);
                failure = e;
                // Isolate endpoint errors, but bound retries during a network outage.
                if (e instanceof java.io.IOException && !(e instanceof CloudClient.UploadException)) break;
            }
        }
        if (failure != null) throw failure;
        return sent;
    }
    static String heartbeat(String deviceId, String deviceName, UsageCollector.BatterySnapshot battery,
                             String currentApp, boolean idle, List<Long> unlocks) throws Exception {
        JSONObject body = new JSONObject();
        body.put("device_id", deviceId); body.put("name", deviceName); body.put("device_name", deviceName); body.put("platform", "android");
        body.put("utc_ms", System.currentTimeMillis());
        if (battery.percent != null) body.put("battery_pct", battery.percent.intValue());
        body.put("is_charging", battery.charging); body.put("current_app", currentApp);
        body.put("is_idle", idle); body.put("status", idle ? "idle" : "online");
        if (!unlocks.isEmpty()) {
            JSONArray events = new JSONArray();
            for (long time : unlocks) events.put(new JSONObject().put("utc_ms", time)
                    .put("kind", "unlock").put("label", "手机解锁"));
            body.put("point_events", events);
        }
        return body.toString();
    }

    static String activity(String deviceId, String deviceName, List<ActivityRebuilder.AppSegment> segments,
                           Location location, String area) throws Exception {
        JSONObject body = new JSONObject();
        body.put("device_id", deviceId); body.put("device_name", deviceName); body.put("platform", "android");
        JSONArray rows = new JSONArray();
        for (ActivityRebuilder.AppSegment segment : segments) {
            JSONObject item = new JSONObject(); item.put("start_utc_ms", segment.startUtcMs);
            item.put("end_utc_ms", segment.endUtcMs); item.put("app_name", segment.appName);
            item.put("is_idle", false); item.put("is_blacklisted", false); rows.put(item);
        }
        body.put("segments", rows);
        if (location != null) {
            JSONArray locations = new JSONArray(); JSONObject item = new JSONObject();
            item.put("utc_ms", location.getTime() > 0 ? location.getTime() : System.currentTimeMillis());
            item.put("lat", location.getLatitude()); item.put("lng", location.getLongitude());
            if (location.hasAccuracy()) item.put("accuracy_m", location.getAccuracy());
            if (!area.isEmpty()) item.put("redacted_area", area);
            locations.put(item); body.put("location_logs", locations);
        }
        return body.toString();
    }
}

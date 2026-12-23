package com.koma.monitor;

import android.content.Context;
import android.location.Location;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.List;

final class UploadQueue {
    static final String HEARTBEAT = "/api/heartbeat", ACTIVITY = "/api/activity";
    private UploadQueue() {}

    // Snapshot rows before HTTP. Both an overlapping upsert and a config revision
    // invalidate late results. A credential rotation keeps ownership of pending work.
    static synchronized int drain(Context context, Prefs prefs, SyncTarget target) throws Exception {
        if (!prefs.active(target)) return 0;
        KomaStore store = KomaStore.get(context);
        int sent = 0;
        Exception failure = null;
        for (KomaStore.Request request : store.batch(target.key)) {
            if (!prefs.active(target)) break;
            try {
                JSONObject body = new JSONObject(request.body);
                if (!target.device.equals(body.optString("device_id"))
                        || !(HEARTBEAT.equals(request.endpoint) || ACTIVITY.equals(request.endpoint))) {
                    throw new IllegalStateException("Unbound legacy payload");
                }
                boolean heartbeat = HEARTBEAT.equals(request.endpoint);
                body.put("device_name", target.name);
                if (heartbeat) body.put("name", target.name);
                if (!CloudClient.postQueued(target, request.endpoint, body, () -> prefs.active(target))) break;
                if (!prefs.active(target) || !store.ack(request, target.key)) continue;
                JSONArray segments = body.optJSONArray("segments");
                prefs.markSent(target, heartbeat, segments == null ? 0 : segments.length());
                sent++;
            } catch (Exception e) {
                if (!prefs.active(target)) break;
                store.failed(request, target.key);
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

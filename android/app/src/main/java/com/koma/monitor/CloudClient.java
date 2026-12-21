package com.koma.monitor;

import android.location.Location;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Locale;

public final class CloudClient {
    private CloudClient() {}

    static final class UploadException extends IOException {
        final int statusCode;
        final boolean dailyWriteLimitReached;

        UploadException(int statusCode, String responseBody) {
            super("HTTP " + statusCode);
            this.statusCode = statusCode;
            this.dailyWriteLimitReached = responseBody.toLowerCase(Locale.ROOT).contains("daily row write limit");
        }
    }

    public static void postHeartbeat(
            String baseUrl,
            String token,
            String deviceId,
            String deviceName,
            UsageCollector.BatterySnapshot battery,
            String currentApp,
            boolean isIdle,
            String unlockEventLabel
    ) throws Exception {
        JSONObject body = new JSONObject();
        body.put("device_id", deviceId);
        body.put("name", deviceName);
        body.put("platform", "android");
        body.put("utc_ms", System.currentTimeMillis());
        if (battery.percent != null) {
            body.put("battery_pct", battery.percent.intValue());
        }
        body.put("is_charging", battery.charging);
        body.put("current_app", currentApp);
        body.put("is_idle", isIdle);
        body.put("status", isIdle ? "idle" : "online");

        if (unlockEventLabel != null && !unlockEventLabel.isEmpty()) {
            JSONArray pts = new JSONArray();
            JSONObject ev = new JSONObject();
            ev.put("utc_ms", System.currentTimeMillis());
            ev.put("kind", "unlock");
            ev.put("label", unlockEventLabel);
            pts.put(ev);
            body.put("point_events", pts);
        }

        postJson(baseUrl + "/api/heartbeat", token, body.toString());
    }

    public static int postActivity(
            String baseUrl,
            String token,
            String deviceId,
            String deviceName,
            List<UsageCollector.AppSegment> segments,
            Location location,
            String area
    ) throws Exception {
        int total = segments.size();
        int batchSize = 200;
        for (int i = 0; i < Math.max(1, total); i += batchSize) {
            JSONObject body = new JSONObject();
            body.put("device_id", deviceId);
            body.put("device_name", deviceName);
            body.put("platform", "android");

            JSONArray segArr = new JSONArray();
            int end = Math.min(total, i + batchSize);
            for (int j = i; j < end; j++) {
                UsageCollector.AppSegment s = segments.get(j);
                JSONObject item = new JSONObject();
                item.put("start_utc_ms", s.startUtcMs);
                item.put("end_utc_ms", s.endUtcMs);
                item.put("app_name", s.appName);
                item.put("is_idle", false);
                item.put("is_blacklisted", false);
                segArr.put(item);
            }
            body.put("segments", segArr);

            if (i == 0 && location != null) {
                JSONArray locArr = new JSONArray();
                JSONObject locObj = new JSONObject();
                locObj.put("utc_ms", location.getTime() > 0 ? location.getTime() : System.currentTimeMillis());
                locObj.put("lat", location.getLatitude());
                locObj.put("lng", location.getLongitude());
                if (location.hasAccuracy()) {
                    locObj.put("accuracy_m", location.getAccuracy());
                }
                if (!area.isEmpty()) locObj.put("redacted_area", area);
                locArr.put(locObj);
                body.put("location_logs", locArr);
            }

            postJson(baseUrl + "/api/activity", token, body.toString());
        }
        return total;
    }

    static void postRaw(String endpoint, String token, String jsonBody) throws Exception {
        URL url = new URL(endpoint);
        HttpURLConnection conn = (HttpURLConnection) url.openConnection();
        try {
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(12_000);
            conn.setReadTimeout(12_000);
            conn.setDoOutput(true);
            conn.setRequestProperty("Authorization", "Bearer " + token);
            conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");

            byte[] bytes = jsonBody.getBytes(StandardCharsets.UTF_8);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(bytes);
            }

            int code = conn.getResponseCode();
            if (code < 200 || code >= 300) {
                StringBuilder err = new StringBuilder();
                if (conn.getErrorStream() != null) {
                    try (BufferedReader br = new BufferedReader(new InputStreamReader(conn.getErrorStream(), StandardCharsets.UTF_8))) {
                        String line;
                        while ((line = br.readLine()) != null) {
                            err.append(line);
                        }
                    }
                }
                throw new UploadException(code, err.toString());
            }
        } finally {
            conn.disconnect();
        }
    }

    private static void postJson(String endpoint, String token, String jsonBody) throws Exception {
        postRaw(endpoint, token, jsonBody);
    }
}

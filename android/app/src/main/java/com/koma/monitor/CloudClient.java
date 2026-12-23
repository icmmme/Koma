package com.koma.monitor;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.IOException;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.function.BooleanSupplier;

public final class CloudClient {
    private CloudClient() {}

    static final class UploadException extends IOException {
        final int statusCode;

        UploadException(int statusCode) {
            super("HTTP " + statusCode);
            this.statusCode = statusCode;
        }
    }

    // v1 could queue a whole day in one request. Retry chunks idempotently
    // and acknowledge the original row only once all chunks have succeeded.
    static boolean postQueued(SyncTarget target, String endpoint, JSONObject body, BooleanSupplier active) throws Exception {
        String url = SyncTarget.normalize(target.url) + endpoint;
        JSONArray segments = body.optJSONArray("segments");
        if (segments == null || segments.length() <= 200) {
            return postRaw(url, target.token, body.toString(), active);
        }
        JSONObject chunk = new JSONObject(body.toString());
        for (int start = 0; start < segments.length(); start += 200) {
            JSONArray rows = new JSONArray();
            for (int i = start; i < Math.min(start + 200, segments.length()); i++) rows.put(segments.get(i));
            chunk.put("segments", rows);
            if (!postRaw(url, target.token, chunk.toString(), active)) return false;
            chunk.remove("location_logs");
        }
        return true;
    }

    private static boolean postRaw(String endpoint, String token, String jsonBody, BooleanSupplier active) throws Exception {
        if (!active.getAsBoolean()) return false;
        URL url = new URL(endpoint);
        HttpURLConnection conn = (HttpURLConnection) url.openConnection();
        try {
            conn.setInstanceFollowRedirects(false);
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(12_000);
            conn.setReadTimeout(12_000);
            conn.setDoOutput(true);
            conn.setRequestProperty("Authorization", "Bearer " + token);
            conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");

            byte[] bytes = jsonBody.getBytes(StandardCharsets.UTF_8);
            if (!active.getAsBoolean()) return false;
            try (OutputStream os = conn.getOutputStream()) {
                os.write(bytes);
            }

            int code = conn.getResponseCode();
            if (code < 200 || code >= 300) throw new UploadException(code);
            return active.getAsBoolean();
        } finally {
            conn.disconnect();
        }
    }
}

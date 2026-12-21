package com.koma.monitor;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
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

    // v1 could queue a whole day in one request. Retry chunks idempotently
    // and acknowledge the original row only once all chunks have succeeded.
    static void postQueued(String endpoint, String token, JSONObject body) throws Exception {
        JSONArray segments = body.optJSONArray("segments");
        if (segments == null || segments.length() <= 200) {
            postRaw(endpoint, token, body.toString());
            return;
        }
        JSONObject chunk = new JSONObject(body.toString());
        for (int start = 0; start < segments.length(); start += 200) {
            JSONArray rows = new JSONArray();
            for (int i = start; i < Math.min(start + 200, segments.length()); i++) rows.put(segments.get(i));
            chunk.put("segments", rows);
            postRaw(endpoint, token, chunk.toString());
            chunk.remove("location_logs");
        }
    }

    private static void postRaw(String endpoint, String token, String jsonBody) throws Exception {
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
}

package com.koma.monitor;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;

public final class Prefs {
    private static final String FILE = "koma_monitor_prefs";
    public static final String DEFAULT_CLOUD_URL = "https://koma.3652424.xyz:8443";

    private final SharedPreferences sp;

    public Prefs(Context context) {
        this.sp = context.getApplicationContext().getSharedPreferences(FILE, Context.MODE_PRIVATE);
    }

    public static String defaultDeviceName() {
        String model = Build.MODEL != null ? Build.MODEL.trim() : "";
        return model.isEmpty() ? "我的手机" : model;
    }

    public static String defaultDeviceId() {
        String raw = Build.MODEL != null ? Build.MODEL.trim().toLowerCase() : "";
        String slug = raw.replaceAll("[^a-z0-9]+", "-").replaceAll("^-+|-+$", "");
        if (slug.isEmpty()) return "android-main";
        String id = "android-" + slug;
        return id.length() > 48 ? id.substring(0, 48) : id;
    }

    public String getCloudUrl() {
        String v = sp.getString("cloud_url", DEFAULT_CLOUD_URL);
        String url = v == null ? "" : v.trim().replaceAll("/+$", "");
        if (url.isEmpty() || url.equalsIgnoreCase("https://koma.3652424.xyz")) {
            return DEFAULT_CLOUD_URL;
        }
        return url;
    }

    public String getDeviceName() {
        String v = sp.getString("device_name", "");
        return v == null || v.trim().isEmpty() ? defaultDeviceName() : v.trim();
    }

    public String getDeviceId() {
        String v = sp.getString("device_id", "");
        return v == null || v.trim().isEmpty() ? defaultDeviceId() : v.trim();
    }

    public String getToken() {
        String v = sp.getString("ingest_token", "");
        return v == null ? "" : v.trim();
    }

    public boolean isLocationEnabled() {
        return sp.getBoolean("location_enabled", false);
    }

    public boolean isServiceEnabled() {
        return sp.getBoolean("service_enabled", false);
    }

    public String getLastSyncText() {
        return sp.getString("last_sync_text", "尚未同步");
    }

    public long getLastHeartbeatAt() {
        return currentUploadTarget().equals(sp.getString("last_heartbeat_target", ""))
                ? sp.getLong("last_heartbeat_at", 0) : 0;
    }

    public long getLastActivityUploadAt() {
        return currentUploadTarget().equals(sp.getString("last_activity_upload_target", ""))
                ? sp.getLong("last_activity_upload_at", 0) : 0;
    }

    public int getLastActivityUploadCount() {
        return sp.getInt("last_activity_upload_count", 0);
    }

    public void saveConfig(String url, String name, String id, String token, boolean locationEnabled) {
        SharedPreferences.Editor ed = sp.edit();
        ed.putString("cloud_url", url.trim().replaceAll("/+$", ""));
        ed.putString("device_name", name.trim());
        ed.putString("device_id", id.trim());
        if (!token.trim().isEmpty()) {
            ed.putString("ingest_token", token.trim());
        }
        ed.putBoolean("location_enabled", locationEnabled);
        synchronized (Prefs.class) {
            ed.apply();
        }
    }

    public void setServiceEnabled(boolean enabled) {
        sp.edit().putBoolean("service_enabled", enabled).apply();
    }

    public void setLastSyncText(String text) {
        sp.edit().putString("last_sync_text", text).apply();
    }

    public void markHeartbeatSent(String url, String deviceId) {
        sp.edit()
                .putString("last_heartbeat_target", url + "\n" + deviceId)
                .putLong("last_heartbeat_at", System.currentTimeMillis())
                .apply();
    }

    public void markActivitySent(String url, String deviceId, int count, long collectedAt) {
        sp.edit()
                .putString("last_activity_upload_target", url + "\n" + deviceId)
                .putLong("last_activity_upload_at", collectedAt)
                .putInt("last_activity_upload_count", count)
                .apply();
    }

    static final class Target {
        final String url, device, name, token, key;

        Target(Prefs prefs) {
            synchronized (Prefs.class) {
                url = prefs.getCloudUrl();
                device = prefs.getDeviceId();
                name = prefs.getDeviceName();
                token = prefs.getToken();
                key = url + "\n" + device;
            }
        }
    }

    String currentUploadTarget() {
        return getCloudUrl() + "\n" + getDeviceId();
    }
}

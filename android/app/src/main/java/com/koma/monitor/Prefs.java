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
        String url = sp.getString("cloud_url", DEFAULT_CLOUD_URL).trim().replaceAll("/+$", "");
        if (url.isEmpty() || (!sp.contains("token_target") && url.equalsIgnoreCase("https://koma.3652424.xyz"))) {
            return DEFAULT_CLOUD_URL;
        }
        return SyncTarget.storedUrl(url);
    }

    public String getDeviceName() {
        String v = sp.getString("device_name", "");
        return v == null || v.trim().isEmpty() ? defaultDeviceName() : v.trim();
    }

    public String getDeviceId() {
        String v = sp.getString("device_id", "");
        return v == null || v.trim().isEmpty() ? defaultDeviceId() : v.trim();
    }

    public boolean isLocationEnabled() {
        return sp.getBoolean("location_enabled", false);
    }

    public boolean isServiceEnabled() {
        return sp.getBoolean("service_enabled", false);
    }

    SyncTarget target() {
        synchronized (Prefs.class) {
            String url = getCloudUrl(), device = getDeviceId();
            String key = url + "\n" + device;
            String owner = sp.getString("token_target", null);
            if (owner == null) {
                // Older releases kept a single unscoped secret. A conflicting receipt requires re-entry.
                owner = SyncTarget.legacyKey(sp.getString("last_heartbeat_target",
                        sp.getString("last_activity_upload_target", key)));
            }
            String token = key.equals(owner) ? sp.getString("ingest_token", "").trim() : "";
            return new SyncTarget(url, device, getDeviceName(), token, isLocationEnabled(),
                    sp.getLong("config_revision", 0), sp.getLong("target_since", 0));
        }
    }

    boolean active(SyncTarget target) {
        return !Thread.currentThread().isInterrupted() && isServiceEnabled()
                && target.urlError == null && !target.token.isEmpty() && sp.getLong("config_revision", 0) == target.revision;
    }

    SyncTarget saveConfig(String url, String name, String id, String token, boolean locationEnabled) {
        synchronized (Prefs.class) {
            SyncTarget old = target();
            SyncTarget next = old.configure(url, id.trim().isEmpty() ? defaultDeviceId() : id.trim(),
                    name.trim().isEmpty() ? defaultDeviceName() : name.trim(), token.trim(),
                    locationEnabled, System.currentTimeMillis());
            if (next.token.isEmpty() && !sp.getString("ingest_token", "").isEmpty()) {
                throw new IllegalArgumentException("请重新填写当前地址和设备的写入 Token");
            }
            // One durable edit includes the scan floor even if the process dies before its next scan.
            boolean saved = sp.edit().putString("cloud_url", next.url).putString("device_name", next.name)
                    .putString("device_id", next.device).putString("ingest_token", next.token)
                    .putString("token_target", next.key).putBoolean("location_enabled", locationEnabled)
                    .putLong("config_revision", next.revision).putLong("target_since", next.since).commit();
            if (!saved) throw new IllegalStateException("配置写入失败，请检查可用存储空间后重试");
            return next;
        }
    }

    public void setServiceEnabled(boolean enabled) {
        synchronized (Prefs.class) {
            sp.edit().putBoolean("service_enabled", enabled)
                    .putLong("config_revision", sp.getLong("config_revision", 0) + 1).apply();
        }
    }

    private long receipt(SyncTarget target, String field) {
        boolean legacy = target.key.equals(SyncTarget.legacyKey(sp.getString(field + "_target", "")));
        return sp.getLong(field + "_at:" + target.key, legacy ? sp.getLong(field + "_at", 0) : 0);
    }

    public long getLastHeartbeatAt() {
        return receipt(target(), "last_heartbeat");
    }

    public long getLastActivityUploadAt() {
        return receipt(target(), "last_activity_upload");
    }

    public int getLastActivityUploadCount() {
        String key = target().key;
        boolean legacy = key.equals(SyncTarget.legacyKey(sp.getString("last_activity_upload_target", "")));
        return sp.getInt("last_activity_upload_count:" + key, legacy ? sp.getInt("last_activity_upload_count", 0) : 0);
    }

    public String getLastSyncText() {
        return sp.getString("last_sync_text:" + target().key, "尚未同步");
    }

    void setLastSyncText(SyncTarget target, String text) {
        synchronized (Prefs.class) {
            if (active(target)) sp.edit().putString("last_sync_text:" + target.key, text).apply();
        }
    }

    void markSent(SyncTarget target, boolean heartbeat, int segments) {
        synchronized (Prefs.class) {
            if (!active(target)) return;
            long now = System.currentTimeMillis();
            if (heartbeat) sp.edit().putLong("last_heartbeat_at:" + target.key, now).apply();
            if (segments > 0) sp.edit().putLong("last_activity_upload_at:" + target.key, now)
                    .putInt("last_activity_upload_count:" + target.key, segments).apply();
        }
    }
}

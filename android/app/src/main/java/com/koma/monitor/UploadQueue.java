package com.koma.monitor;

import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;
import android.location.Location;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.List;

/** Durable request queue used when the phone loses connectivity or the service is killed. */
final class UploadQueue extends SQLiteOpenHelper {
    private static final String DB = "koma_upload_queue.db";
    private static final int VERSION = 1;
    private static final int MAX_ROWS = 200;

    UploadQueue(Context context) { super(context.getApplicationContext(), DB, null, VERSION); }

    @Override public void onCreate(SQLiteDatabase db) {
        db.execSQL("CREATE TABLE pending (id INTEGER PRIMARY KEY AUTOINCREMENT, endpoint TEXT NOT NULL, body TEXT NOT NULL, created_ms INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0)");
        db.execSQL("CREATE INDEX pending_created ON pending(created_ms)");
    }

    @Override public void onUpgrade(SQLiteDatabase db, int oldVersion, int newVersion) { }

    synchronized void enqueue(String endpoint, String body) {
        SQLiteDatabase db = getWritableDatabase();
        ContentValues values = new ContentValues();
        values.put("endpoint", endpoint);
        values.put("body", body);
        values.put("created_ms", System.currentTimeMillis());
        db.insert("pending", null, values);
        db.execSQL("DELETE FROM pending WHERE id NOT IN (SELECT id FROM pending ORDER BY id DESC LIMIT ?)", new Object[]{MAX_ROWS});
    }

    synchronized int size() {
        try (Cursor c = getReadableDatabase().rawQuery("SELECT count(*) FROM pending", null)) {
            return c.moveToFirst() ? c.getInt(0) : 0;
        }
    }

    synchronized int drain(String baseUrl, String token) {
        int sent = 0;
        try (Cursor c = getReadableDatabase().query("pending", new String[]{"id","endpoint","body"}, null, null, null, null, "id ASC", "50")) {
            while (c.moveToNext()) {
                long id = c.getLong(0);
                try {
                    CloudClient.postRaw(baseUrl + c.getString(1), token, c.getString(2));
                    getWritableDatabase().delete("pending", "id=?", new String[]{Long.toString(id)});
                    sent++;
                } catch (Exception failure) {
                    break;
                }
            }
        }
        return sent;
    }

    static String heartbeat(String deviceId, String deviceName, UsageCollector.BatterySnapshot battery,
                             String currentApp, boolean idle, String unlockLabel) throws Exception {
        JSONObject body = new JSONObject();
        body.put("device_id", deviceId); body.put("name", deviceName); body.put("platform", "android");
        body.put("utc_ms", System.currentTimeMillis());
        if (battery.percent != null) body.put("battery_pct", battery.percent.intValue());
        body.put("is_charging", battery.charging); body.put("current_app", currentApp);
        body.put("is_idle", idle); body.put("status", idle ? "idle" : "online");
        if (unlockLabel != null && !unlockLabel.isEmpty()) {
            JSONArray events = new JSONArray();
            JSONObject event = new JSONObject(); event.put("utc_ms", System.currentTimeMillis());
            event.put("kind", "unlock"); event.put("label", unlockLabel); events.put(event);
            body.put("point_events", events);
        }
        return body.toString();
    }

    static String activity(String deviceId, String deviceName, List<UsageCollector.AppSegment> segments,
                           Location location, String area) throws Exception {
        JSONObject body = new JSONObject();
        body.put("device_id", deviceId); body.put("device_name", deviceName); body.put("platform", "android");
        JSONArray rows = new JSONArray();
        for (UsageCollector.AppSegment segment : segments) {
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

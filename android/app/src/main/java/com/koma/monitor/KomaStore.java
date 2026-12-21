package com.koma.monitor;

import android.content.Context;
import android.database.Cursor;
import android.database.DatabaseUtils;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;
import android.location.Location;

import org.json.JSONArray;
import org.json.JSONObject;

import java.time.ZoneId;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

import static com.koma.monitor.ActivityRebuilder.*;
import static com.koma.monitor.UploadQueue.ACTIVITY;
import static com.koma.monitor.UploadQueue.HEARTBEAT;

final class KomaStore extends SQLiteOpenHelper {
    private static final int VERSION = 2;
    private static final long DAY = 86_400_000L;
    private static final int MAX_ROWS = 2000;
    private static KomaStore instance;

    static synchronized KomaStore get(Context context) {
        if (instance == null) instance = new KomaStore(context.getApplicationContext());
        return instance;
    }

    private KomaStore(Context context) {
        super(context, "koma_upload_queue.db", null, VERSION);
    }

    @Override public void onCreate(SQLiteDatabase db) {
        db.execSQL("CREATE TABLE raw_events(timestamp_ms INTEGER NOT NULL,event_type INTEGER NOT NULL,"
                + "package_name TEXT NOT NULL,app_name TEXT,queued INTEGER DEFAULT 0,"
                + "UNIQUE(timestamp_ms,event_type,package_name))");
        db.execSQL("CREATE INDEX raw_pending ON raw_events(event_type,queued,timestamp_ms)");
        db.execSQL("CREATE TABLE activity_segments(start_ms INTEGER PRIMARY KEY,end_ms INTEGER NOT NULL,"
                + "package_name TEXT NOT NULL,app_name TEXT NOT NULL,synced INTEGER NOT NULL DEFAULT 0,"
                + "updated_ms INTEGER NOT NULL,queue_id INTEGER)");
        db.execSQL("CREATE INDEX segment_pending ON activity_segments(synced,queue_id)");
        db.execSQL("CREATE TABLE collection_state(id INTEGER PRIMARY KEY CHECK(id=1),"
                + "last_scanned_ms INTEGER DEFAULT 0,last_persisted_ms INTEGER DEFAULT 0,"
                + "last_uploaded_ms INTEGER DEFAULT 0,open_package TEXT,open_start_ms INTEGER DEFAULT 0,"
                + "target_key TEXT DEFAULT '',cleaned_ms INTEGER DEFAULT 0)");
        db.execSQL("INSERT INTO collection_state(id) VALUES(1)");
        db.execSQL("CREATE TABLE deferred_locations(timestamp_ms INTEGER PRIMARY KEY,body TEXT NOT NULL)");
        db.execSQL("CREATE TABLE outbox(id INTEGER PRIMARY KEY AUTOINCREMENT,endpoint TEXT NOT NULL,"
                + "body TEXT NOT NULL,created_ms INTEGER NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,"
                + "last_error TEXT,slot TEXT UNIQUE)");
    }

    @Override public void onUpgrade(SQLiteDatabase db, int oldVersion, int newVersion) {
        if (oldVersion != 1) throw new IllegalStateException("Unknown queue version " + oldVersion);
        onCreate(db);
        try (Cursor c = db.rawQuery("SELECT endpoint,body,created_ms,attempts FROM pending ORDER BY id", null)) {
            while (c.moveToNext()) {
                String slot = null;
                if (HEARTBEAT.equals(c.getString(0))) {
                    try {
                        JSONArray events = new JSONObject(c.getString(1)).optJSONArray("point_events");
                        if (events == null || events.length() == 0) slot = "heartbeat";
                    } catch (org.json.JSONException ignored) {
                        // Preserve unrecognized v1 payloads for diagnosis.
                    }
                }
                insert(db, c.getString(0), c.getString(1), slot, c.getLong(2), c.getInt(3));
            }
        }
        db.execSQL("DROP TABLE pending");
    }

    private static long insert(SQLiteDatabase db, String endpoint, String body, String slot,
                               long now, int attempts) {
        android.content.ContentValues values = new android.content.ContentValues();
        values.put("endpoint", endpoint);
        values.put("body", body);
        values.put("slot", slot);
        values.put("created_ms", now);
        values.put("attempts", attempts);
        long id = db.insertWithOnConflict("outbox", null, values, SQLiteDatabase.CONFLICT_REPLACE);
        if (id < 0) throw new IllegalStateException("Outbox write failed");
        return id;
    }

    int size() {
        return (int) DatabaseUtils.queryNumEntries(getReadableDatabase(), "outbox");
    }

    long scanFrom(long now) {
        long last = DatabaseUtils.longForQuery(getReadableDatabase(),
                "SELECT last_scanned_ms FROM collection_state", null);
        return last > 0 && last <= now ? Math.max(now - 3 * DAY, last - 300_000L) : now - 2 * DAY;
    }

    private static Result rebuild(SQLiteDatabase db, List<RawEvent> events, long from, long now, boolean active) {
        try (android.database.sqlite.SQLiteStatement add = db.compileStatement(
                "INSERT OR IGNORE INTO raw_events(timestamp_ms,event_type,package_name,app_name) VALUES(?,?,?,?)")) {
            for (RawEvent e : events) {
                add.bindLong(1, e.timestamp);
                add.bindLong(2, e.type);
                add.bindString(3, e.pkg);
                if (e.label == null) add.bindNull(4); else add.bindString(4, e.label);
                add.executeInsert();
            }
        }
        // Replay the touched days from local storage. Seed with the preceding
        // foreground transition so a long-running app keeps its original start.
        long day = midnight(from, ZoneId.systemDefault());
        List<RawEvent> history = new ArrayList<>();
        try (Cursor c = db.rawQuery("SELECT timestamp_ms,event_type,package_name,app_name FROM raw_events "
                + "WHERE timestamp_ms BETWEEN COALESCE((SELECT max(timestamp_ms) FROM raw_events "
                + "WHERE timestamp_ms<? AND event_type IN (1,16,17,26,27)),?) AND ? ORDER BY timestamp_ms,rowid",
                new String[]{String.valueOf(day), String.valueOf(day), String.valueOf(now)})) {
            while (c.moveToNext()) history.add(new RawEvent(c.getLong(0), c.getInt(1), c.getString(2), c.getString(3)));
        }
        Result result = ActivityRebuilder.rebuild(history, day, now, active);
        for (AppSegment s : result.segments) {
            if (s.endUtcMs < from - MERGE_GAP_MS) continue;
            db.execSQL("INSERT OR REPLACE INTO activity_segments(start_ms,end_ms,package_name,app_name,updated_ms) "
                    + "SELECT ?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM activity_segments "
                    + "WHERE start_ms=? AND end_ms=? AND package_name=? AND app_name=?)",
                    new Object[]{s.startUtcMs,s.endUtcMs,s.packageName,s.appName,now,
                            s.startUtcMs,s.endUtcMs,s.packageName,s.appName});
        }
        db.execSQL("UPDATE collection_state SET last_scanned_ms=?,last_persisted_ms=?,open_package=?,open_start_ms=?",
                new Object[]{now,now,result.open == null ? null : result.open.pkg,
                        result.open == null ? 0 : result.open.timestamp});
        return result;
    }

    void persist(Prefs prefs, List<RawEvent> events, long from, long now, boolean active,
                 UsageCollector.BatterySnapshot battery, Long fallbackUnlock) throws Exception {
        Prefs.Target config = new Prefs.Target(prefs);
        String device = config.device, name = config.name, target = config.key;
        SQLiteDatabase db = getWritableDatabase();
        db.beginTransaction();
        try {
            String old = DatabaseUtils.stringForQuery(db, "SELECT target_key FROM collection_state", null);
            if (!target.equals(old)) {
                db.execSQL("UPDATE collection_state SET target_key=?,last_uploaded_ms=0", new Object[]{target});
                db.execSQL("UPDATE activity_segments SET synced=0");
                db.execSQL("UPDATE raw_events SET queued=0 WHERE event_type=?", new Object[]{UNLOCKED});
            }
            Result result = events == null ? new Result() : rebuild(db, events, from, now, active);
            String app = active ? "手机使用中" : "锁屏待机";
            if (result.open != null && result.open.label != null) app = result.open.label;

            insert(db, HEARTBEAT, UploadQueue.heartbeat(device,name,battery,app,!active,Collections.emptyList()),
                    "heartbeat",now,0);
            if (fallbackUnlock != null) {
                db.execSQL("INSERT OR IGNORE INTO raw_events(timestamp_ms,event_type,package_name) VALUES(?,?,?)",
                        new Object[]{fallbackUnlock,UNLOCKED,""});
            }
            // Defer overflow in the source tables instead of evicting unsent requests.
            int remaining = MAX_ROWS - size();
            List<Long> unlocks = new ArrayList<>();
            try (Cursor c = db.rawQuery("SELECT DISTINCT timestamp_ms FROM raw_events WHERE event_type=? "
                    + "AND queued=0 ORDER BY timestamp_ms LIMIT ?",
                    new String[]{String.valueOf(UNLOCKED),String.valueOf(Math.max(0,remaining)*64)})) {
                while (c.moveToNext()) unlocks.add(c.getLong(0));
            }
            for (int i = 0; i < unlocks.size(); i += 64) {
                List<Long> batch = unlocks.subList(i, Math.min(i+64,unlocks.size()));
                insert(db, HEARTBEAT, UploadQueue.heartbeat(device,name,battery,app,!active,batch),null,now,0);
                db.execSQL("UPDATE raw_events SET queued=1 WHERE event_type=? AND timestamp_ms BETWEEN ? AND ?",
                        new Object[]{UNLOCKED,batch.get(0),batch.get(batch.size()-1)});
                remaining--;
            }
            queueSegments(db, device, name, now, remaining);
            flushLocations(db);
            if (now - DatabaseUtils.longForQuery(db,"SELECT cleaned_ms FROM collection_state",null) >= DAY) {
                db.execSQL("DELETE FROM raw_events WHERE timestamp_ms<?", new Object[]{now-14*DAY});
                db.execSQL("DELETE FROM activity_segments WHERE end_ms<?", new Object[]{now-30*DAY});
                db.execSQL("UPDATE collection_state SET cleaned_ms=?", new Object[]{now});
            }
            db.setTransactionSuccessful();
        } finally {
            db.endTransaction();
        }
    }

    private static void queueSegments(SQLiteDatabase db, String device, String name, long now,
                                      int remaining) throws Exception {
        while (remaining-- > 0) {
            List<AppSegment> rows = new ArrayList<>();
            try (Cursor c = db.rawQuery("SELECT start_ms,end_ms,package_name,app_name FROM activity_segments "
                    + "WHERE synced=0 AND queue_id IS NULL ORDER BY start_ms LIMIT 200", null)) {
                while (c.moveToNext()) rows.add(new AppSegment(c.getLong(0),c.getLong(1),c.getString(2),c.getString(3)));
            }
            if (rows.isEmpty()) break;
            // Coalesce extensions of the same single segment while offline.
            String slot = rows.size() == 1 ? "segment:" + rows.get(0).startUtcMs : null;
            long id = insert(db, ACTIVITY, UploadQueue.activity(device,name,rows,null,""),slot,now,0);
            db.execSQL("UPDATE activity_segments SET queue_id=? WHERE synced=0 AND queue_id IS NULL AND start_ms<=?",
                    new Object[]{id,rows.get(rows.size()-1).startUtcMs});
        }
    }

    void location(Prefs prefs, Location loc, String area) throws Exception {
        String body = UploadQueue.activity(prefs.getDeviceId(),prefs.getDeviceName(),Collections.emptyList(),loc,area);
        SQLiteDatabase db = getWritableDatabase();
        db.beginTransaction();
        try {
            db.execSQL("INSERT OR IGNORE INTO deferred_locations VALUES(?,?)", new Object[]{loc.getTime(),body});
            flushLocations(db);
            db.setTransactionSuccessful();
        } finally {
            db.endTransaction();
        }
    }

    // A full outbox must not discard samples that cannot be queried again.
    private void flushLocations(SQLiteDatabase db) {
        int room = MAX_ROWS - 1 - (int) DatabaseUtils.queryNumEntries(db, "outbox",
                "slot IS NULL OR slot!='heartbeat'");
        if (room <= 0) return;
        db.execSQL("INSERT OR IGNORE INTO outbox(endpoint,body,slot,created_ms) "
                + "SELECT ?,body,'location:'||timestamp_ms,timestamp_ms FROM deferred_locations "
                + "ORDER BY timestamp_ms LIMIT ?", new Object[]{ACTIVITY,room});
        db.execSQL("DELETE FROM deferred_locations WHERE EXISTS "
                + "(SELECT 1 FROM outbox WHERE slot='location:'||timestamp_ms)");
    }

    static final class Request {
        final long id;
        final String endpoint, body;

        Request(Cursor c) {
            id = c.getLong(0);
            endpoint = c.getString(1);
            body = c.getString(2);
        }
    }

    List<Request> batch(String target) {
        List<Request> requests = new ArrayList<>();
        try (Cursor c = getReadableDatabase().rawQuery("SELECT id,endpoint,body FROM outbox "
                + "WHERE EXISTS(SELECT 1 FROM collection_state WHERE target_key=?) "
                + "ORDER BY CASE WHEN slot='heartbeat' THEN 1 ELSE 0 END,attempts,id LIMIT 50", new String[]{target})) {
            while (c.moveToNext()) requests.add(new Request(c));
        }
        return requests;
    }

    boolean ack(Request request, String target) {
        SQLiteDatabase db = getWritableDatabase();
        db.beginTransaction();
        try {
            if (db.delete("outbox","id=? AND EXISTS(SELECT 1 FROM collection_state WHERE target_key=?)",
                    new String[]{String.valueOf(request.id),target}) == 0) return false;
            db.execSQL("UPDATE activity_segments SET synced=1,queue_id=NULL WHERE queue_id=?", new Object[]{request.id});
            flushLocations(db);
            db.execSQL("UPDATE collection_state SET last_uploaded_ms=?",new Object[]{System.currentTimeMillis()});
            db.setTransactionSuccessful();
            return true;
        } finally {
            db.endTransaction();
        }
    }

    void failed(Request request, Exception failure) {
        getWritableDatabase().execSQL("UPDATE outbox SET attempts=attempts+1,last_error=? WHERE id=?",
                new Object[]{failure.toString(),request.id});
    }
}
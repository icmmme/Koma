package com.koma.monitor;

import android.content.Context;
import android.database.Cursor;
import android.database.DatabaseUtils;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;
import android.location.Location;

import java.time.ZoneId;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

import static com.koma.monitor.ActivityRebuilder.*;
import static com.koma.monitor.SyncTarget.DAY;
import static com.koma.monitor.UploadQueue.ACTIVITY;
import static com.koma.monitor.UploadQueue.HEARTBEAT;

final class KomaStore extends SQLiteOpenHelper {
    private static final int VERSION = 3;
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
        createTables(db, false);
    }

    // Only the v2 ownership migration has existing values to carry over in these optional columns.
    // Existing v3 databases keep their schema and new writes name only the columns they need.
    private static void createTables(SQLiteDatabase db, boolean fromV2) {
        db.execSQL("CREATE TABLE raw_events(target_key TEXT NOT NULL,timestamp_ms INTEGER NOT NULL,event_type INTEGER NOT NULL,"
                + "package_name TEXT NOT NULL,app_name TEXT,queued INTEGER DEFAULT 0,"
                + "UNIQUE(target_key,timestamp_ms,event_type,package_name))");
        db.execSQL("CREATE INDEX target_events ON raw_events(target_key,event_type,queued,timestamp_ms)");
        db.execSQL("CREATE TABLE activity_segments(target_key TEXT NOT NULL,start_ms INTEGER NOT NULL,end_ms INTEGER NOT NULL,"
                + "package_name TEXT NOT NULL,app_name TEXT NOT NULL,synced INTEGER NOT NULL DEFAULT 0,"
                + "updated_ms INTEGER NOT NULL,queue_id INTEGER,PRIMARY KEY(target_key,start_ms))");
        db.execSQL("CREATE INDEX target_segments ON activity_segments(target_key,synced,queue_id,start_ms)");
        db.execSQL("CREATE TABLE collection_state(target_key TEXT PRIMARY KEY NOT NULL,since_ms INTEGER DEFAULT 0,"
                + "last_scanned_ms INTEGER DEFAULT 0,cleaned_ms INTEGER DEFAULT 0"
                + (fromV2 ? ",last_persisted_ms INTEGER,last_uploaded_ms INTEGER,open_package TEXT,open_start_ms INTEGER" : "") + ")");
        db.execSQL("CREATE TABLE deferred_locations(target_key TEXT NOT NULL,timestamp_ms INTEGER NOT NULL,"
                + "body TEXT NOT NULL,PRIMARY KEY(target_key,timestamp_ms))");
        db.execSQL("CREATE TABLE outbox(id INTEGER PRIMARY KEY AUTOINCREMENT,target_key TEXT NOT NULL,endpoint TEXT NOT NULL,"
                + "body TEXT NOT NULL,created_ms INTEGER NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,"
                + (fromV2 ? "last_error TEXT," : "") + "slot TEXT,UNIQUE(target_key,slot))");
    }

    @Override public void onUpgrade(SQLiteDatabase db, int oldVersion, int newVersion) {
        // The empty key is quarantined. Neither a new configuration nor a device ID in
        // a payload proves which server owned a v1 queue or an unbound v2 database.
        if (oldVersion == 1) {
            onCreate(db);
            db.execSQL("INSERT INTO collection_state(target_key) VALUES('')");
            db.execSQL("INSERT INTO outbox(id,target_key,endpoint,body,created_ms,attempts) "
                    + "SELECT id,'',endpoint,body,created_ms,attempts FROM pending");
            db.execSQL("DROP TABLE pending");
            return;
        }
        if (oldVersion != 2) throw new IllegalStateException("Unknown queue version " + oldVersion);
        Object[] owner = {SyncTarget.legacyKey(DatabaseUtils.stringForQuery(db,
                "SELECT COALESCE(target_key,'') FROM collection_state", null))};
        String[] tables = {"collection_state", "raw_events", "activity_segments", "deferred_locations", "outbox"};
        for (String table : tables) db.execSQL("ALTER TABLE " + table + " RENAME TO old_" + table);
        createTables(db, true);
        db.execSQL("INSERT INTO collection_state(target_key,last_scanned_ms,cleaned_ms,last_persisted_ms,last_uploaded_ms,"
                + "open_package,open_start_ms) SELECT ?,last_scanned_ms,cleaned_ms,last_persisted_ms,last_uploaded_ms,"
                + "open_package,open_start_ms FROM old_collection_state", owner);
        db.execSQL("INSERT INTO raw_events SELECT ?,timestamp_ms,event_type,package_name,app_name,queued FROM old_raw_events", owner);
        db.execSQL("INSERT INTO activity_segments SELECT ?,start_ms,end_ms,package_name,app_name,synced,updated_ms,queue_id "
                + "FROM old_activity_segments", owner);
        db.execSQL("INSERT INTO deferred_locations SELECT ?,timestamp_ms,body FROM old_deferred_locations", owner);
        db.execSQL("INSERT INTO outbox(id,target_key,endpoint,body,created_ms,attempts,last_error,slot) "
                + "SELECT id,?,endpoint,body,created_ms,attempts,last_error,slot FROM old_outbox", owner);
        for (String table : tables) db.execSQL("DROP TABLE old_" + table);
    }

    private static long insert(SQLiteDatabase db, String key, String endpoint, String body, String slot, long now) {
        android.content.ContentValues values = new android.content.ContentValues();
        values.put("target_key", key);
        values.put("endpoint", endpoint);
        values.put("body", body);
        values.put("slot", slot);
        values.put("created_ms", now);
        long id = db.insertWithOnConflict("outbox", null, values, SQLiteDatabase.CONFLICT_REPLACE);
        if (id < 0) throw new IllegalStateException("Outbox write failed");
        return id;
    }

    int size(String key) {
        return (int) DatabaseUtils.queryNumEntries(getReadableDatabase(), "outbox", "target_key=?", new String[]{key});
    }

    int otherPending(String key) {
        return (int) DatabaseUtils.queryNumEntries(getReadableDatabase(), "outbox", "target_key!=?", new String[]{key});
    }

    SyncTarget.Scan scan(SyncTarget target, long now) {
        SQLiteDatabase db = getWritableDatabase();
        // Only a genuinely empty installation may bootstrap two days of usage. This also
        // protects upgrades where preferences changed before the previous app persisted a scan.
        db.execSQL("INSERT OR IGNORE INTO collection_state(target_key,since_ms) SELECT ?,"
                + "CASE WHEN ?=0 AND EXISTS(SELECT 1 FROM collection_state) THEN ? ELSE ? END",
                new Object[]{target.key,target.since,now + 1,target.since});
        try (Cursor c = db.rawQuery("SELECT since_ms,last_scanned_ms FROM collection_state WHERE target_key=?",
                new String[]{target.key})) {
            c.moveToFirst();
            return new SyncTarget.Scan(Math.max(target.since, c.getLong(0)), c.getLong(1), now);
        }
    }

    private static String rebuild(SQLiteDatabase db, String key, List<RawEvent> events, SyncTarget.Scan scan, boolean active) {
        try (android.database.sqlite.SQLiteStatement add = db.compileStatement(
                "INSERT OR IGNORE INTO raw_events(target_key,timestamp_ms,event_type,package_name,app_name) VALUES(?,?,?,?,?)")) {
            add.bindString(1, key);
            for (RawEvent e : events) {
                if (!scan.owns(e.timestamp)) continue;
                add.bindLong(2, e.timestamp);
                add.bindLong(3, e.type);
                add.bindString(4, e.pkg);
                if (e.label == null) add.bindNull(5); else add.bindString(5, e.label);
                add.executeInsert();
            }
        }
        // The preceding foreground transition also has to belong to this activation.
        long day = Math.max(scan.since, midnight(scan.from, ZoneId.systemDefault()));
        List<RawEvent> history = new ArrayList<>();
        try (Cursor c = db.rawQuery("SELECT timestamp_ms,event_type,package_name,app_name FROM raw_events "
                + "WHERE target_key=? AND timestamp_ms BETWEEN COALESCE((SELECT max(timestamp_ms) FROM raw_events "
                + "WHERE target_key=? AND timestamp_ms>=? AND timestamp_ms<? AND event_type IN (1,16,17,26,27)),?) "
                + "AND ? ORDER BY timestamp_ms,rowid", new String[]{key,key,String.valueOf(scan.since),
                String.valueOf(day),String.valueOf(day),String.valueOf(scan.now)})) {
            while (c.moveToNext()) history.add(new RawEvent(c.getLong(0), c.getInt(1), c.getString(2), c.getString(3)));
        }
        Result result = ActivityRebuilder.rebuild(history, day, scan.now, active);
        for (AppSegment s : result.segments) {
            if (s.endUtcMs < scan.from - MERGE_GAP_MS) continue;
            db.execSQL("INSERT OR REPLACE INTO activity_segments(target_key,start_ms,end_ms,package_name,app_name,updated_ms) "
                    + "SELECT ?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM activity_segments "
                    + "WHERE target_key=? AND start_ms=? AND end_ms=? AND package_name=? AND app_name=?)",
                    new Object[]{key,s.startUtcMs,s.endUtcMs,s.packageName,s.appName,scan.now,
                            key,s.startUtcMs,s.endUtcMs,s.packageName,s.appName});
        }
        db.execSQL("UPDATE collection_state SET last_scanned_ms=? WHERE target_key=?", new Object[]{scan.now,key});
        return result.open == null ? null : result.open.label;
    }

    void persist(Prefs prefs, SyncTarget target, List<RawEvent> events, SyncTarget.Scan scan, boolean active,
                 UsageCollector.BatterySnapshot battery, Long fallbackUnlock) throws Exception {
        String device = target.device, name = target.name, key = target.key;
        long now = scan.now;
        SQLiteDatabase db = getWritableDatabase();
        db.beginTransaction();
        try {
            if (!prefs.active(target)) return;
            String app = events == null ? null : rebuild(db, key, events, scan, active);
            if (app == null) app = active ? "手机使用中" : "锁屏待机";

            insert(db,key,HEARTBEAT,UploadQueue.heartbeat(device,name,battery,app,!active,Collections.emptyList()),
                    "heartbeat",now);
            if (fallbackUnlock != null && scan.owns(fallbackUnlock)) {
                db.execSQL("INSERT OR IGNORE INTO raw_events(target_key,timestamp_ms,event_type,package_name) VALUES(?,?,?,?)",
                        new Object[]{key,fallbackUnlock,UNLOCKED,""});
            }
            // Defer overflow in the source tables instead of evicting unsent requests.
            int remaining = MAX_ROWS - size(key);
            List<Long> unlocks = new ArrayList<>();
            try (Cursor c = db.rawQuery("SELECT DISTINCT timestamp_ms FROM raw_events WHERE target_key=? AND event_type=? "
                    + "AND queued=0 ORDER BY timestamp_ms LIMIT ?",
                    new String[]{key,String.valueOf(UNLOCKED),String.valueOf(Math.max(0,remaining)*64)})) {
                while (c.moveToNext()) unlocks.add(c.getLong(0));
            }
            for (int i = 0; i < unlocks.size(); i += 64) {
                List<Long> batch = unlocks.subList(i, Math.min(i+64,unlocks.size()));
                insert(db,key,HEARTBEAT,UploadQueue.heartbeat(device,name,battery,app,!active,batch),null,now);
                db.execSQL("UPDATE raw_events SET queued=1 WHERE target_key=? AND event_type=? AND timestamp_ms BETWEEN ? AND ?",
                        new Object[]{key,UNLOCKED,batch.get(0),batch.get(batch.size()-1)});
                remaining--;
            }
            queueSegments(db, target, now, remaining);
            flushLocations(db, key);
            if (now - DatabaseUtils.longForQuery(db,"SELECT cleaned_ms FROM collection_state WHERE target_key=?",new String[]{key}) >= DAY) {
                db.execSQL("DELETE FROM raw_events WHERE target_key=? AND timestamp_ms<? AND (event_type!=? OR queued=1)",
                        new Object[]{key,now-14*DAY,UNLOCKED});
                db.execSQL("DELETE FROM activity_segments WHERE target_key=? AND end_ms<? AND synced=1", new Object[]{key,now-30*DAY});
                db.execSQL("UPDATE collection_state SET cleaned_ms=? WHERE target_key=?", new Object[]{now,key});
            }
            if (prefs.active(target)) db.setTransactionSuccessful();
        } finally {
            db.endTransaction();
        }
    }

    private static void queueSegments(SQLiteDatabase db, SyncTarget target, long now, int remaining) throws Exception {
        while (remaining-- > 0) {
            List<AppSegment> rows = new ArrayList<>();
            try (Cursor c = db.rawQuery("SELECT start_ms,end_ms,package_name,app_name FROM activity_segments "
                    + "WHERE target_key=? AND synced=0 AND queue_id IS NULL ORDER BY start_ms LIMIT 200", new String[]{target.key})) {
                while (c.moveToNext()) rows.add(new AppSegment(c.getLong(0),c.getLong(1),c.getString(2),c.getString(3)));
            }
            if (rows.isEmpty()) break;
            // Coalesce extensions of the same single segment while offline.
            String slot = rows.size() == 1 ? "segment:" + rows.get(0).startUtcMs : null;
            long id = insert(db,target.key,ACTIVITY,UploadQueue.activity(target.device,target.name,rows,null,""),slot,now);
            db.execSQL("UPDATE activity_segments SET queue_id=? WHERE target_key=? AND synced=0 AND queue_id IS NULL AND start_ms<=?",
                    new Object[]{id,target.key,rows.get(rows.size()-1).startUtcMs});
        }
    }

    void location(Prefs prefs, SyncTarget target, SyncTarget.Scan scan, Location loc, String area) throws Exception {
        if (!target.locationEnabled || !scan.owns(loc.getTime()) || !prefs.active(target)) return;
        String body = UploadQueue.activity(target.device,target.name,Collections.emptyList(),loc,area);
        SQLiteDatabase db = getWritableDatabase();
        db.beginTransaction();
        try {
            db.execSQL("INSERT OR IGNORE INTO deferred_locations VALUES(?,?,?)", new Object[]{target.key,loc.getTime(),body});
            flushLocations(db, target.key);
            if (prefs.active(target)) db.setTransactionSuccessful();
        } finally {
            db.endTransaction();
        }
    }

    // A full outbox must not discard samples that cannot be queried again.
    private static void flushLocations(SQLiteDatabase db, String key) {
        int room = MAX_ROWS - 1 - (int) DatabaseUtils.queryNumEntries(db, "outbox",
                "target_key=? AND (slot IS NULL OR slot!='heartbeat')", new String[]{key});
        if (room <= 0) return;
        db.execSQL("INSERT OR IGNORE INTO outbox(target_key,endpoint,body,slot,created_ms) "
                + "SELECT target_key,?,body,'location:'||timestamp_ms,timestamp_ms FROM deferred_locations "
                + "WHERE target_key=? ORDER BY timestamp_ms LIMIT ?", new Object[]{ACTIVITY,key,room});
        db.execSQL("DELETE FROM deferred_locations WHERE target_key=? AND EXISTS "
                + "(SELECT 1 FROM outbox WHERE target_key=? AND slot='location:'||timestamp_ms)", new Object[]{key,key});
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

    List<Request> batch(String key) {
        List<Request> requests = new ArrayList<>();
        try (Cursor c = getReadableDatabase().rawQuery("SELECT id,endpoint,body FROM outbox WHERE target_key=? "
                + "ORDER BY CASE WHEN slot='heartbeat' THEN 1 ELSE 0 END,attempts,id LIMIT 50", new String[]{key})) {
            while (c.moveToNext()) requests.add(new Request(c));
        }
        return requests;
    }

    boolean ack(Request request, String key) {
        SQLiteDatabase db = getWritableDatabase();
        db.beginTransaction();
        try {
            if (db.delete("outbox","id=? AND target_key=?", new String[]{String.valueOf(request.id),key}) == 0) return false;
            db.execSQL("UPDATE activity_segments SET synced=1,queue_id=NULL WHERE target_key=? AND queue_id=?", new Object[]{key,request.id});
            flushLocations(db, key);
            db.setTransactionSuccessful();
            return true;
        } finally {
            db.endTransaction();
        }
    }

    void failed(Request request, String key) {
        getWritableDatabase().execSQL("UPDATE outbox SET attempts=attempts+1 WHERE target_key=? AND id=?",
                new Object[]{key,request.id});
    }
}

#!/usr/bin/env python3
"""Import private YYYY-MM-DD.json exports and optional health.json to a new Collector database."""
import argparse
import datetime as dt
import hashlib
import json
import sqlite3
import sys
import time
from pathlib import Path

if __package__:
    from .recovery import fresh_database
else:
    from recovery import fresh_database


MIGRATIONS = Path(__file__).resolve().with_name("migrations")
BUCKET_MS = 300_000


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def timestamp(value):
    instant = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    if instant.tzinfo is None:
        raise ValueError("Expected a timestamp with a time zone")
    return round(instant.timestamp() * 1000)


def import_day(db, day, date, now):
    if day["date"] != date or day["mode"] != "private":
        raise ValueError(f"Expected a private day export for {date}")
    for device in day["devices"]:
        db.execute("""INSERT INTO devices
            (device_id, name, platform, last_seen_utc_ms, battery_pct, is_charging,
             current_app, current_title, is_idle, status, updated_utc_ms)
            VALUES (:device_id, :name, :platform, :last_seen_utc_ms, :battery_pct, :is_charging,
                    :current_app, :current_title, :is_idle, :status, :updated)
            ON CONFLICT(device_id) DO UPDATE SET
              name=excluded.name, platform=excluded.platform, last_seen_utc_ms=excluded.last_seen_utc_ms,
              battery_pct=excluded.battery_pct, is_charging=excluded.is_charging,
              current_app=excluded.current_app, current_title=excluded.current_title,
              is_idle=excluded.is_idle, status=excluded.status, updated_utc_ms=excluded.updated_utc_ms
            WHERE excluded.last_seen_utc_ms >= devices.last_seen_utc_ms""", dict(device, updated=now))
    for lane in day["swimlanes"]:
        for item in lane["segments"]:
            # Older day views returned an entire overnight interval on both days.
            db.execute("""INSERT INTO activity_segments
                (device_id, start_utc_ms, end_utc_ms, date_iso, app_name, title, category,
                 is_idle, is_blacklisted, updated_utc_ms)
                SELECT :device_id, :start_utc_ms, :end_utc_ms, :date, :app_name, :title,
                       :category, :is_idle, :is_blacklisted, :updated
                WHERE NOT EXISTS (SELECT 1 FROM activity_segments
                    WHERE device_id=:device_id AND start_utc_ms=:start_utc_ms AND date_iso<>:date
                      AND end_utc_ms=:end_utc_ms AND app_name=:app_name AND title=:title
                      AND category=:category AND is_idle=:is_idle AND is_blacklisted=:is_blacklisted)""",
                dict(item, date=date, category=item.get("category", ""), updated=now))
        for item in lane.get("point_events", []):
            db.execute("""INSERT INTO point_events
                (id, device_id, date_iso, utc_ms, kind, label, detail, created_utc_ms)
                VALUES (:id, :device_id, :date, :utc_ms, :kind, :label, :detail, :updated)""",
                dict(item, date=date, detail=item.get("detail", ""), updated=now))
    for item in day.get("locations", []):
        db.execute("""INSERT INTO location_logs
            (id, device_id, date_iso, utc_ms, lat, lng, accuracy_m, place_name, redacted_area, created_utc_ms)
            VALUES (:id, :device_id, :date, :utc_ms, :lat, :lng, :accuracy_m, :place_name, :redacted_area, :updated)""",
            dict(item, date=date, place_name=item.get("place_name", ""), updated=now))
    for item in day.get("browser_segments", []):
        # Match browser.mjs so a device replay updates the same interval.
        key = json.dumps(["browser", item["device_id"], item["start_utc_ms"]], ensure_ascii=False, separators=(",", ":"))
        payload = {"domain": item["domain"], "browser": item["browser"], "event_type": "browser_visit",
                   "media_playing": item.get("media_playing", False), "title": item.get("title", "")}
        db.execute("""INSERT INTO events
            (event_id, device_id, source, event_type, start_utc_ms, end_utc_ms, payload_json, received_utc_ms)
            VALUES (?, ?, 'browser', 'browser_tab', ?, ?, ?, ?)""",
            (hashlib.sha256(key.encode()).hexdigest(), item["device_id"], item["start_utc_ms"],
             item["end_utc_ms"], json.dumps(payload, ensure_ascii=False, separators=(",", ":")), now))


def import_heart_rate(db, date, summary, heart):
    # A compatibility export has exact sample times, but may cover fewer days
    # or buckets than the private day summaries.
    buckets = {}
    for row in summary.get("hr_buckets", []):
        key = row["bucket_utc_ms"]
        if key in buckets:
            raise ValueError(f"Duplicate heart rate bucket for {date}")
        buckets[key] = row
    seen = set()
    for point in heart.get("samples", []):
        ts = timestamp(point["ts"])
        key = ts // BUCKET_MS * BUCKET_MS
        if key in seen:
            raise ValueError(f"Multiple exported samples for one five-minute bucket on {date}")
        seen.add(key)
        buckets[key] = {**buckets.get(key, {}), **point, "latest_ts_utc_ms": ts, "latest_bpm": point["bpm"]}
    latest = summary.get("hr_latest_utc_ms")
    for key, row in buckets.items():
        ts = row.get("latest_ts_utc_ms")
        if ts is None:
            ts = latest if latest is not None and key <= latest < key + BUCKET_MS else key
        bpm = row["latest_bpm"]
        db.execute("""INSERT INTO health_hr_buckets
            (date_iso, bucket_utc_ms, latest_ts_utc_ms, latest_bpm, avg_bpm, min_bpm, max_bpm, sample_count)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
            (date, key, ts, bpm, row.get("avg_bpm", bpm), row.get("min_bpm", bpm),
             row.get("max_bpm", bpm), row.get("sample_count", 1)))


def import_health(db, date, summary, record, now):
    if summary.get("date", date) != date:
        raise ValueError(f"Health date does not match {date}")
    heart = record.get("heart_rate", {})
    steps = max(summary.get("steps", 0), record.get("steps", {}).get("total", 0))
    resting = summary.get("hr_resting")
    db.execute("""INSERT INTO health_daily
        (date_iso, steps, hourly_steps_json, active_calories, total_calories, distance_m, resting_hr,
         spo2_latest, spo2_utc_ms, stress_latest, band_battery_pct, band_updated_utc_ms, workouts_json, updated_utc_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        (date, steps, json.dumps(summary.get("hourly_steps", {})),
         summary.get("active_calories"), summary.get("total_calories"), summary.get("distance_m"),
         resting if resting is not None else heart.get("resting"), summary.get("spo2_latest"),
         summary.get("spo2_utc_ms"), summary.get("stress_latest"), summary.get("band_battery_pct"),
         summary.get("band_updated_utc_ms"), json.dumps(summary.get("workouts", record.get("workouts", []))), now))
    import_heart_rate(db, date, summary, heart)
    sessions = record.get("sleep_sessions") or summary.get("sleep_sessions")
    if not sessions:
        sleep = record.get("sleep") or summary.get("sleep")
        if not sleep:
            return
        sessions = [sleep]
        print(f"{date}: only an aggregate sleep summary was available", file=sys.stderr)
    for sleep in sessions:
        start = sleep["start_utc_ms"] if "start_utc_ms" in sleep else timestamp(sleep["start"])
        end = sleep["end_utc_ms"] if "end_utc_ms" in sleep else timestamp(sleep["end"])
        db.execute("""INSERT INTO sleep_sessions
            (wake_date_iso, start_utc_ms, end_utc_ms, duration_min, deep_min, light_min, rem_min,
             awake_min, score, source, stages_json, updated_utc_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (date, start, end, sleep["duration_min"], sleep.get("deep_min", 0), sleep.get("light_min", 0),
             sleep.get("rem_min", 0), sleep.get("awake_min", 0), sleep.get("score", 0),
             sleep.get("source", "history-export"), json.dumps(sleep.get("stages", [])), now))


def import_history(folder, target):
    with fresh_database(target) as db:
        migrations = sorted(MIGRATIONS.glob("*.sql"))
        if not migrations:
            raise ValueError(f"Missing Collector migrations in {MIGRATIONS}")
        for migration in migrations:
            db.executescript(migration.read_text(encoding="utf-8"))
        files = {path.stem: path for path in folder.iterdir() if path.suffix == ".json"}
        days = {date: path for date, path in files.items() if date[0].isdigit()}
        records = {}
        if "health" in files:
            for record in read_json(files["health"]):
                date = record["date"]
                if date in records:
                    raise ValueError(f"Duplicate health record for {date}")
                records[date] = record
        if not days and not records:
            raise ValueError(f"No day or health exports found in {folder}")
        now = time.time_ns() // 1_000_000
        for date in sorted(days.keys() | records.keys()):
            if dt.date.fromisoformat(date).isoformat() != date:
                raise ValueError(f"Invalid export date: {date}")
            summary = {}
            if date in days:
                day = read_json(days[date])
                import_day(db, day, date, now)
                summary = day.get("health") or {}
            if summary or date in records:
                import_health(db, date, summary, records.get(date, {}), now)
        tables = ("devices", "activity_segments", "point_events", "location_logs", "events",
                  "health_daily", "health_hr_buckets", "sleep_sessions")
        counts = {table: db.execute(f"SELECT count(*) FROM {table}").fetchone()[0] for table in tables}
    for table, count in counts.items():
        print(table, count)
    print("ok")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    parser.add_argument("target", type=Path)
    args = parser.parse_args()
    try:
        import_history(args.folder, args.target)
    except (OSError, ValueError, KeyError, TypeError, sqlite3.Error) as error:
        parser.error(str(error))

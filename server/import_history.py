"""Import private day JSON exports into a fresh Collector database."""
import datetime as dt
import json
import sqlite3
import sys
import time
from pathlib import Path

def import_history(folder, target):
    db = sqlite3.connect(target)
    db.executescript((Path(__file__).resolve().parents[1] / "cloud/migrations/0001_init.sql").read_text(encoding="utf8"))
    now = int(time.time()*1000)
    def read(path):
        return json.loads(path.read_text(encoding="utf-8-sig"))
    records = {r["date"]:r for r in read(folder/"health.json")}
    with db:
        for path in sorted(folder.glob("2*.json")):
            data = read(path)
            date = data["date"]
            if date != path.stem or data["mode"] != "private":
                raise ValueError("Unexpected day export")
            for d in data["devices"]:
                db.execute("""INSERT OR REPLACE INTO devices VALUES
                    (:device_id,:name,:platform,:last_seen_utc_ms,:battery_pct,:is_charging,
                    :current_app,:current_title,:is_idle,:status,:updated)""",dict(d,updated=now))
            for lane in data["swimlanes"]:
                for item in lane["segments"]:
                    db.execute("""INSERT INTO activity_segments VALUES
                        (:device_id,:start_utc_ms,:end_utc_ms,:date,:app_name,:title,:category,
                        '',:plan_name,:is_idle,:is_blacklisted,:updated)""",dict(item,date=date,updated=now))
                for item in lane["point_events"]:
                    db.execute("""INSERT INTO point_events VALUES
                        (:id,:device_id,:date,:utc_ms,:kind,:label,:detail,:updated)""",dict(item,date=date,updated=now))
            for item in data["locations"]:
                db.execute("""INSERT INTO location_logs VALUES
                    (:id,:device_id,:date,:utc_ms,:lat,:lng,:accuracy_m,:place_name,:redacted_area,:updated)""",
                    dict(item,date=date,updated=now))
            if date not in records:
                continue
            h = data["health"]
            db.execute("""INSERT INTO health_daily VALUES
                (:date,:steps,:hours,:active_calories,NULL,:distance_m,:hr_resting,:spo2_latest,
                :spo2_utc_ms,:stress_latest,:band_battery_pct,:band_updated_utc_ms,'[]',:updated)""",
                dict(h,hours=json.dumps(h["hourly_steps"]),updated=now))
            for point in records[date]["heart_rate"]["samples"]:
                ts = int(dt.datetime.fromisoformat(point["ts"].replace("Z","+00:00")).timestamp()*1000)
                db.execute("INSERT INTO health_hr_buckets VALUES (?,?,?,?,?,?,?,1)",
                           (date,ts//300000*300000,ts,point["bpm"],point["avg_bpm"],point["min_bpm"],point["max_bpm"]))
            for sleep in records[date].get("sleep_sessions",[]):
                db.execute("""INSERT INTO sleep_sessions VALUES
                    (:date,:start_utc_ms,:end_utc_ms,:duration_min,:deep_min,:light_min,:rem_min,:awake_min,
                     :score,:source,'[]',:updated)""",dict(sleep,date=date,updated=now))
    for table in ["devices","activity_segments","point_events","location_logs","health_hr_buckets","sleep_sessions"]:
        print(table,db.execute("SELECT count(*) FROM "+table).fetchone()[0])
    print(db.execute("PRAGMA integrity_check").fetchone()[0])
    db.close()

if __name__ == "__main__":
    target = Path(sys.argv[2])
    if target.exists():
        raise SystemExit("Use a fresh target")
    import_history(Path(sys.argv[1]),target)


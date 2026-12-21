#!/usr/bin/env python3
"""Small self-hosted Koma collector.

The collector deliberately uses only Python's standard library so it can run on
the existing Debian VPS without Docker or a package download. It accepts the
current Koma client endpoints and the new idempotent batch event endpoint.
"""
from __future__ import annotations

import hashlib
import json
import os
import secrets
import sqlite3
import threading
import time
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

MAX_BODY = 2 * 1024 * 1024
DB_PATH = Path(os.environ.get("KOMA_DB_PATH", "/var/lib/koma/koma.db"))
INGEST_TOKEN = os.environ.get("KOMA_INGEST_TOKEN", "")
READ_TOKEN = os.environ.get("KOMA_READ_TOKEN", INGEST_TOKEN)
HOST = os.environ.get("KOMA_HOST", "127.0.0.1")
PORT = int(os.environ.get("KOMA_PORT", "4823"))


def now_ms() -> int:
    return int(time.time() * 1000)


def get_db() -> sqlite3.Connection:
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(DB_PATH, timeout=30, check_same_thread=False)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA busy_timeout=30000")
    db.execute("PRAGMA journal_mode=WAL")
    db.execute("PRAGMA synchronous=NORMAL")
    return db


SCHEMA = """
CREATE TABLE IF NOT EXISTS devices (
  device_id TEXT PRIMARY KEY, name TEXT NOT NULL, platform TEXT NOT NULL,
  last_seen_utc_ms INTEGER NOT NULL, battery_pct INTEGER, is_charging INTEGER NOT NULL DEFAULT 0,
  current_app TEXT NOT NULL DEFAULT '', current_title TEXT NOT NULL DEFAULT '',
  is_idle INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'online', updated_utc_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS activity_segments (
  device_id TEXT NOT NULL, start_utc_ms INTEGER NOT NULL, end_utc_ms INTEGER NOT NULL,
  app_name TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', category TEXT NOT NULL DEFAULT '',
  is_idle INTEGER NOT NULL DEFAULT 0, is_blacklisted INTEGER NOT NULL DEFAULT 0,
  updated_utc_ms INTEGER NOT NULL, PRIMARY KEY(device_id, start_utc_ms)
);
CREATE INDEX IF NOT EXISTS activity_time_idx ON activity_segments(start_utc_ms, end_utc_ms);
CREATE TABLE IF NOT EXISTS location_logs (
  id TEXT PRIMARY KEY, device_id TEXT NOT NULL, utc_ms INTEGER NOT NULL,
  lat REAL, lng REAL, accuracy_m REAL, redacted_area TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS health_payloads (
  payload_id TEXT PRIMARY KEY, date_iso TEXT NOT NULL, received_utc_ms INTEGER NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS health_daily (
  date_iso TEXT PRIMARY KEY, payload_json TEXT NOT NULL, updated_utc_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS health_hr_buckets (
  date_iso TEXT NOT NULL, bucket_utc_ms INTEGER NOT NULL, latest_ts_utc_ms INTEGER NOT NULL,
  latest_bpm INTEGER NOT NULL, avg_bpm REAL NOT NULL, min_bpm INTEGER NOT NULL, max_bpm INTEGER NOT NULL,
  sample_count INTEGER NOT NULL, PRIMARY KEY(date_iso, bucket_utc_ms)
);
CREATE TABLE IF NOT EXISTS event_outbox (
  device_id TEXT NOT NULL, client_event_id TEXT NOT NULL, event_type TEXT NOT NULL,
  start_utc_ms INTEGER, end_utc_ms INTEGER, payload_json TEXT NOT NULL,
  received_utc_ms INTEGER NOT NULL, PRIMARY KEY(device_id, client_event_id)
);
"""


class Collector(BaseHTTPRequestHandler):
    server_version = "KomaCollector/0.1"
    db_lock = threading.RLock()

    def log_message(self, fmt: str, *args: object) -> None:
        print(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] {fmt % args}", flush=True)

    def send_json(self, status: int, value: object) -> None:
        data = json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def token_ok(self, read: bool = False) -> bool:
        expected = READ_TOKEN if read else INGEST_TOKEN
        if not expected:
            return False
        header = self.headers.get("Authorization", "")
        supplied = header[7:].strip() if header.lower().startswith("bearer ") else ""
        return bool(supplied) and secrets.compare_digest(supplied, expected)

    def body(self) -> dict:
        raw_length = self.headers.get("Content-Length", "0")
        try:
            length = int(raw_length)
        except ValueError as exc:
            raise ValueError("invalid content length") from exc
        if length < 0 or length > MAX_BODY:
            raise ValueError("request body too large")
        value = json.loads(self.rfile.read(length) or b"{}")
        if not isinstance(value, dict):
            raise ValueError("request body must be an object")
        return value

    def do_GET(self) -> None:  # noqa: N802
        path = urlparse(self.path).path
        if path == "/healthz":
            self.send_json(200, {"ok": True, "service": "koma-collector"})
            return
        if not self.token_ok(read=True):
            self.send_json(401, {"error": "Unauthorized"})
            return
        with self.db_lock, get_db() as db:
            if path in ("/v1/devices", "/api/devices/current"):
                rows = [dict(row) for row in db.execute("SELECT * FROM devices ORDER BY device_id")]
                self.send_json(200, {"devices": rows})
                return
            if path == "/v1/timeline":
                query = parse_qs(urlparse(self.path).query)
                start = int(query.get("from", [0])[0])
                end = int(query.get("to", [now_ms()])[0])
                rows = [dict(row) for row in db.execute(
                    "SELECT * FROM activity_segments WHERE end_utc_ms > ? AND start_utc_ms < ? ORDER BY start_utc_ms",
                    (start, end),
                )]
                self.send_json(200, {"segments": rows})
                return
            if path in ("/api/private/overview", "/api/private/day"):
                query = parse_qs(urlparse(self.path).query)
                date = query.get("date", [time.strftime("%Y-%m-%d")])[0]
                response = self.day_view(db, date, path.endswith("/day"))
                self.send_json(200, response)
                return
        self.send_json(404, {"error": "Not Found"})

    def do_POST(self) -> None:  # noqa: N802
        if not self.token_ok():
            self.send_json(401, {"error": "Unauthorized"})
            return
        try:
            payload = self.body()
            path = urlparse(self.path).path
            if path == "/api/heartbeat":
                result = self.heartbeat(payload)
            elif path == "/api/activity":
                result = self.activity(payload)
            elif path == "/api/health":
                result = self.health(payload)
            elif path == "/v1/events/batch":
                result = self.batch(payload)
            else:
                self.send_json(404, {"error": "Not Found"})
                return
            self.send_json(200, result)
        except (ValueError, KeyError, json.JSONDecodeError) as exc:
            self.send_json(400, {"error": str(exc)})
        except sqlite3.Error as exc:
            self.send_json(503, {"error": "database unavailable", "detail": str(exc)})

    @staticmethod
    def device_id(payload: dict) -> str:
        value = str(payload.get("device_id", "")).strip()
        if not value or len(value) > 128:
            raise ValueError("device_id is required")
        return value

    def heartbeat(self, payload: dict) -> dict:
        device = self.device_id(payload)
        stamp = int(payload.get("utc_ms") or now_ms())
        with self.db_lock, get_db() as db:
            db.execute("""INSERT INTO devices(device_id,name,platform,last_seen_utc_ms,battery_pct,is_charging,
                current_app,current_title,is_idle,status,updated_utc_ms)
                VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(device_id) DO UPDATE SET
                name=excluded.name, platform=excluded.platform,
                last_seen_utc_ms=MAX(devices.last_seen_utc_ms,excluded.last_seen_utc_ms),
                battery_pct=COALESCE(excluded.battery_pct,devices.battery_pct),
                is_charging=excluded.is_charging,current_app=excluded.current_app,
                current_title=excluded.current_title,is_idle=excluded.is_idle,status=excluded.status,
                updated_utc_ms=excluded.updated_utc_ms""", (
                device, str(payload.get("device_name") or device), str(payload.get("platform") or "unknown"),
                stamp, payload.get("battery_pct"), int(bool(payload.get("is_charging"))),
                str(payload.get("current_app") or ""), str(payload.get("current_title") or ""),
                int(bool(payload.get("is_idle"))), str(payload.get("status") or "online"), now_ms(),
            ))
            db.commit()
        return {"ok": True, "device_id": device, "last_seen_utc_ms": stamp}

    def activity(self, payload: dict) -> dict:
        device = self.device_id(payload)
        count = 0
        with self.db_lock, get_db() as db:
            for raw in payload.get("segments", [])[:2000]:
                if not isinstance(raw, dict):
                    continue
                start = int(raw.get("start_utc_ms") or 0)
                end = int(raw.get("end_utc_ms") or 0)
                if end <= start:
                    continue
                db.execute("""INSERT INTO activity_segments
                    (device_id,start_utc_ms,end_utc_ms,app_name,title,category,is_idle,is_blacklisted,updated_utc_ms)
                    VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(device_id,start_utc_ms) DO UPDATE SET
                    end_utc_ms=MAX(activity_segments.end_utc_ms,excluded.end_utc_ms),
                    title=excluded.title,category=excluded.category,is_idle=excluded.is_idle,
                    is_blacklisted=excluded.is_blacklisted,updated_utc_ms=excluded.updated_utc_ms""", (
                    device, start, end, str(raw.get("app_name") or "未知应用"), str(raw.get("title") or ""),
                    str(raw.get("category") or ""), int(bool(raw.get("is_idle"))), int(bool(raw.get("is_blacklisted"))), now_ms(),
                ))
                count += 1
            for raw in payload.get("location_logs", [])[:200]:
                if not isinstance(raw, dict):
                    continue
                stamp = int(raw.get("utc_ms") or now_ms())
                location_id = str(raw.get("id") or f"{device}:loc:{stamp}")
                db.execute("""INSERT INTO location_logs(id,device_id,utc_ms,lat,lng,accuracy_m,redacted_area)
                    VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET lat=excluded.lat,lng=excluded.lng,
                    accuracy_m=excluded.accuracy_m,redacted_area=excluded.redacted_area""", (
                    location_id, device, stamp, raw.get("lat"), raw.get("lng"), raw.get("accuracy_m"), str(raw.get("redacted_area") or ""),
                ))
            db.commit()
        return {"ok": True, "device_id": device, "segments": count}

    def health(self, payload: dict) -> dict:
        date = str(payload.get("date") or time.strftime("%Y-%m-%d"))
        canonical = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        payload_id = hashlib.sha256(f"{date}:{canonical}".encode()).hexdigest()
        with self.db_lock, get_db() as db:
            db.execute("INSERT OR IGNORE INTO health_payloads VALUES(?,?,?,?)", (payload_id, date, now_ms(), canonical))
            db.execute("""INSERT INTO health_daily(date_iso,payload_json,updated_utc_ms) VALUES(?,?,?)
                       ON CONFLICT(date_iso) DO UPDATE SET payload_json=excluded.payload_json,
                       updated_utc_ms=excluded.updated_utc_ms""", (date, canonical, now_ms()))
            for item in payload.get("heart_rate", []) if isinstance(payload.get("heart_rate"), list) else []:
                if not isinstance(item, dict):
                    continue
                stamp = int(item.get("timestamp") or item.get("ts") or 0)
                bpm = int(float(item.get("value") or item.get("bpm") or 0))
                if stamp <= 0 or bpm <= 0 or bpm >= 255:
                    continue
                bucket = stamp // 300000 * 300000
                old = db.execute("SELECT * FROM health_hr_buckets WHERE date_iso=? AND bucket_utc_ms=?", (date, bucket)).fetchone()
                if old is None:
                    db.execute("INSERT INTO health_hr_buckets VALUES(?,?,?,?,?,?,?,?)", (date, bucket, stamp, bpm, bpm, bpm, bpm, 1))
                else:
                    count = int(old["sample_count"]) + 1
                    db.execute("UPDATE health_hr_buckets SET latest_ts_utc_ms=?, latest_bpm=?, avg_bpm=?, min_bpm=?, max_bpm=?, sample_count=? WHERE date_iso=? AND bucket_utc_ms=?", (
                        max(int(old["latest_ts_utc_ms"]), stamp), bpm if stamp >= int(old["latest_ts_utc_ms"]) else int(old["latest_bpm"]),
                        (float(old["avg_bpm"]) * int(old["sample_count"]) + bpm) / count,
                        min(int(old["min_bpm"]), bpm), max(int(old["max_bpm"]), bpm), count, date, bucket))
            db.commit()
        return {"ok": True, "date": date, "updated_dates": [date]}

    @staticmethod
    def day_view(db: sqlite3.Connection, date: str, day: bool) -> dict:
        devices = [dict(row) for row in db.execute("SELECT * FROM devices ORDER BY last_seen_utc_ms DESC")]
        start = int(time.mktime(time.strptime(date, "%Y-%m-%d")) * 1000)
        end = start + 86400000
        activities = []
        for row in db.execute("SELECT * FROM activity_segments WHERE end_utc_ms>? AND start_utc_ms<? ORDER BY start_utc_ms", (start, end)):
            item = dict(row)
            item.update({"id": f"{item['device_id']}:{item['start_utc_ms']}", "device_name": next((d["name"] for d in devices if d["device_id"] == item["device_id"]), item["device_id"]), "duration_ms": max(0, item["end_utc_ms"] - item["start_utc_ms"]), "platform": next((d["platform"] for d in devices if d["device_id"] == item["device_id"]), "unknown")})
            activities.append(item)
        health_row = db.execute("SELECT payload_json FROM health_daily WHERE date_iso=?", (date,)).fetchone()
        raw = json.loads(health_row[0]) if health_row else {}
        hr = [dict(row) for row in db.execute("SELECT bucket_utc_ms,latest_ts_utc_ms,latest_bpm,avg_bpm,min_bpm,max_bpm FROM health_hr_buckets WHERE date_iso=? ORDER BY bucket_utc_ms", (date,))]
        health = {"date": date, "steps": 0, "hourly_steps": {}, "hr_latest": hr[-1]["latest_bpm"] if hr else None, "hr_latest_utc_ms": hr[-1]["latest_ts_utc_ms"] if hr else None, "hr_min": min((x["min_bpm"] for x in hr), default=None), "hr_max": max((x["max_bpm"] for x in hr), default=None), "hr_avg": round(sum(x["avg_bpm"] for x in hr) / len(hr)) if hr else None, "hr_resting": None, "hr_buckets": hr, "spo2_latest": None, "spo2_utc_ms": None, "stress_latest": None, "distance_m": None, "active_calories": None, "band_battery_pct": None, "band_updated_utc_ms": None, "awake_status": "unknown", "sleep": None}
        steps = raw.get("steps")
        if isinstance(steps, list):
            health["steps"] = max([int(x.get("total", x.get("count", 0))) for x in steps if isinstance(x, dict)] or [0])
            health["hourly_steps"] = {str(x.get("hour")): int(x.get("delta", 0)) for x in steps if isinstance(x, dict) and x.get("hour") is not None}
        breakdown = {}
        for item in activities:
            if not item["is_idle"]: breakdown[item["app_name"]] = breakdown.get(item["app_name"], 0) + item["duration_ms"]
        apps = sorted(({"app_name": k, "duration_ms": v, "pct": 0} for k, v in breakdown.items()), key=lambda x: x["duration_ms"], reverse=True)[:12]
        total = sum(x["duration_ms"] for x in apps)
        for item in apps: item["pct"] = round(item["duration_ms"] * 100 / total) if total else 0
        if day:
            return {"mode": "private", "date": date, "tz": "Asia/Shanghai", "generated_utc_ms": now_ms(), "selected_device_id": None, "devices": devices, "swimlanes": [{"device_id": d["device_id"], "name": d["name"], "platform": d["platform"], "segments": [x for x in activities if x["device_id"] == d["device_id"]], "point_events": []} for d in devices], "hourly_activities": [], "app_breakdown": apps, "locations": [], "location_redacted": False, "health": health}
        return {"mode": "private", "date": date, "tz": "Asia/Shanghai", "generated_utc_ms": now_ms(), "stats": {"online_devices": sum(1 for d in devices if now_ms() - d["last_seen_utc_ms"] < 300000), "total_devices": len(devices), "day_total_ms": sum(x["duration_ms"] for x in activities if not x["is_idle"]), "overlap_note": True, "span_days": 1, "first_date": date, "last_date": date}, "devices": devices, "health": health, "recent_activities": list(reversed(activities[-20:])), "app_breakdown": apps}

    def batch(self, payload: dict) -> dict:
        device = self.device_id(payload)
        accepted = duplicates = 0
        with self.db_lock, get_db() as db:
            for raw in payload.get("events", [])[:5000]:
                if not isinstance(raw, dict) or not str(raw.get("client_event_id") or ""):
                    continue
                event_id = str(raw["client_event_id"])
                cur = db.execute("INSERT OR IGNORE INTO event_outbox VALUES(?,?,?,?,?,?,?)", (
                    device, event_id, str(raw.get("event_type") or raw.get("type") or "event"),
                    raw.get("start_utc_ms"), raw.get("end_utc_ms"),
                    json.dumps(raw, ensure_ascii=False, separators=(",", ":")), now_ms(),
                ))
                if cur.rowcount:
                    accepted += 1
                else:
                    duplicates += 1
            db.commit()
        return {"ok": True, "accepted": accepted, "duplicates": duplicates}


def main() -> None:
    if len(INGEST_TOKEN) < 16:
        raise SystemExit("KOMA_INGEST_TOKEN must contain at least 16 characters")
    with get_db() as db:
        db.executescript(SCHEMA)
    server = ThreadingHTTPServer((HOST, PORT), Collector)
    print(f"Koma Collector listening on {HOST}:{PORT}, database={DB_PATH}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()

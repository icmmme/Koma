#!/usr/bin/env python3
"""Periodic bridge pushing Huawei Health local API metrics into Koma Collector."""
from __future__ import annotations

import argparse
from collections import defaultdict
import datetime as dt
import hashlib
import json
from pathlib import Path
import sys
import time
import urllib.error
import urllib.request

TZ_SHANGHAI = dt.timezone(dt.timedelta(hours=8))
SLEEP_STAGE_MAP = {
    "PROFESSIONAL_SLEEP_DEEP": "deep",
    "PROFESSIONAL_SLEEP_SHALLOW": "light",
    "PROFESSIONAL_SLEEP_DREAM": "rem",
    "PROFESSIONAL_SLEEP_WAKE": "awake",
}


def load_config(repo_root: Path) -> dict:
    cfg_path = repo_root / "cloud" / ".huawei-health.local.json"
    if not cfg_path.exists():
        raise FileNotFoundError(f"Missing config: {cfg_path}")
    cfg = json.loads(cfg_path.read_text(encoding="utf-8"))

    secrets_path = repo_root / "cloud" / ".secrets.local.txt"
    ingest_token = ""
    local_ingest_token = ""
    if secrets_path.exists():
        for line in secrets_path.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if line.startswith("INGEST_TOKEN="):
                ingest_token = line.split("=", 1)[1].strip()
            elif line.startswith("LOCAL_INGEST_TOKEN="):
                local_ingest_token = line.split("=", 1)[1].strip()
    if not ingest_token and not local_ingest_token:
        raise RuntimeError(f"LOCAL_INGEST_TOKEN not found in {secrets_path}")
    cfg["ingest_token"] = ingest_token or local_ingest_token
    cfg["local_ingest_token"] = local_ingest_token or ingest_token
    return cfg


def http_post_json(url: str, token: str, payload: dict, timeout: int = 60) -> dict:
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=body,
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
            "User-Agent": "KomaHuaweiBridge/1.0",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read().decode("utf-8")
        return json.loads(raw) if raw else {}


def ms_to_date_iso(ms: int) -> str:
    return dt.datetime.fromtimestamp(ms / 1000.0, tz=TZ_SHANGHAI).strftime("%Y-%m-%d")


def ms_to_hour(ms: int) -> int:
    return dt.datetime.fromtimestamp(ms / 1000.0, tz=TZ_SHANGHAI).hour


def record_day_to_iso(record_day: int | str) -> str | None:
    s = str(record_day).strip()
    if len(s) == 8 and s.isdigit():
        return f"{s[:4]}-{s[4:6]}-{s[6:8]}"
    return None


def safe_float(val) -> float | None:
    if val is None or val == "":
        return None
    try:
        return float(val)
    except (TypeError, ValueError):
        return None


def build_sleep_sessions(records: list[dict]) -> list[dict]:
    """Reconstruct contiguous sleep sessions and merged stages from 1-minute points."""
    points_by_ts: dict[int, tuple[int, int, str]] = {}
    for rec in records:
        st = rec.get("startTime")
        en = rec.get("endTime")
        if not isinstance(st, (int, float)) or not isinstance(en, (int, float)) or en <= st:
            continue
        stage = None
        for sp in rec.get("samplePoints") or []:
            mapped = SLEEP_STAGE_MAP.get(str(sp.get("key") or ""))
            if mapped:
                stage = mapped
                break
        if stage:
            points_by_ts[int(st)] = (int(st), int(en), stage)

    if not points_by_ts:
        return []

    ordered = [points_by_ts[k] for k in sorted(points_by_ts)]
    groups: list[list[tuple[int, int, str]]] = []
    current: list[tuple[int, int, str]] = []
    for pt in ordered:
        if current and pt[0] - current[-1][1] > 30 * 60_000:
            groups.append(current)
            current = [pt]
        else:
            current.append(pt)
    if current:
        groups.append(current)

    sessions: list[dict] = []
    for grp in groups:
        stages: list[dict] = []
        asleep_sec = 0
        for st, en, stage in grp:
            dur = max(60, int(round((en - st) / 1000.0)))
            if stage in ("deep", "light", "rem"):
                asleep_sec += dur
            if stages and stages[-1]["stage"] == stage and st <= stages[-1]["end_time"] + 60_000:
                stages[-1]["end_time"] = max(stages[-1]["end_time"], en)
                stages[-1]["duration_seconds"] = max(
                    60, int(round((stages[-1]["end_time"] - stages[-1]["start_time"]) / 1000.0))
                )
            else:
                stages.append(
                    {
                        "stage": stage,
                        "start_time": st,
                        "end_time": en,
                        "duration_seconds": dur,
                    }
                )
        if asleep_sec < 15 * 60:
            continue
        sessions.append(
            {
                "session_start_time": grp[0][0],
                "session_end_time": grp[-1][1],
                "duration_seconds": asleep_sec,
                "source": "huawei-cloud",
                "stages": stages,
            }
        )
    return sessions


def _extract_activity_rows(section_obj) -> list[dict]:
    if isinstance(section_obj, list):
        return section_obj
    if isinstance(section_obj, dict):
        for k in ("records", "data", "items"):
            if isinstance(section_obj.get(k), list):
                return section_obj[k]
    return []


def load_bridge_state(repo_root: Path) -> dict:
    state_path = repo_root / "cloud" / ".huawei-health-state.local.json"
    if not state_path.exists():
        return {"last_hr_ts_ms": 0, "day_hashes": {}}
    try:
        data = json.loads(state_path.read_text(encoding="utf-8"))
        if isinstance(data, dict):
            return {
                "last_hr_ts_ms": int(data.get("last_hr_ts_ms") or 0),
                "day_hashes": dict(data.get("day_hashes") or {}),
                "hr_hashes": dict(data.get("hr_hashes") or {}),
            }
    except (OSError, ValueError, TypeError):
        pass
    return {"last_hr_ts_ms": 0, "day_hashes": {}}


def save_bridge_state(repo_root: Path, state: dict) -> None:
    state_path = repo_root / "cloud" / ".huawei-health-state.local.json"
    day_hashes = dict(state.get("day_hashes") or {})
    if len(day_hashes) > 14:
        for old_key in sorted(day_hashes.keys())[:-14]:
            day_hashes.pop(old_key, None)
    payload = {"last_hr_ts_ms": int(state.get("last_hr_ts_ms") or 0), "day_hashes": day_hashes}
    payload["hr_hashes"] = {day: hashes for day, hashes in state.get("hr_hashes", {}).items()
                            if day in day_hashes}
    temp = state_path.with_suffix(".tmp")
    temp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    temp.replace(state_path)


def sync_once(
    cfg: dict,
    days: int = 2,
    state: dict | None = None,
    force_full: bool = False,
) -> dict:
    now_ms = int(time.time() * 1000)
    raw = None
    for attempt in range(4):
        try:
            raw = http_post_json(
                cfg["local_api_url"],
                cfg["api_key"],
                {"phone": cfg["phone"], "days": days, "types": [7, 9, 11, 16]},
                timeout=180,
            )
            break
        except (TimeoutError, OSError, urllib.error.URLError):
            if attempt < 3:
                time.sleep((15, 45, 120)[attempt])
                continue
            raise
    assert raw is not None
    if not isinstance(raw, dict) or not (raw.get("datasets") or raw.get("activity")):
        raise ValueError("Huawei Health returned no datasets or activity")
    datasets = raw.get("datasets") or {}
    activity = raw.get("activity") or {}

    per_day: dict[str, dict] = defaultdict(
        lambda: {
            "heart_rate": [],
            "spo2": [],
            "stress": None,
            "stress_ts": 0,
            "sleep": [],
            "steps_total": 0,
            "hourly_steps": defaultdict(int),
            "distance_m": None,
            "active_kcal": None,
            "band_updated_utc_ms": 0,
        }
    )

    latest_hr_bpm: int | None = None
    latest_hr_ts = 0
    latest_band_ts = 0

    # 1. Heart rate (1-minute granularity)
    hr_records = (datasets.get("7_HEART_RATE.json") or {}).get("records") or []
    for rec in hr_records:
        st = rec.get("startTime")
        en = rec.get("endTime") or st
        if not isinstance(st, (int, float)):
            continue
        ts_ms = int(en if isinstance(en, (int, float)) else st)
        val = None
        for sp in rec.get("samplePoints") or []:
            val = safe_float(sp.get("value"))
            if val is not None and 25 <= val < 255:
                break
        if val is None or not 25 <= val < 255:
            continue
        bpm = round(val)
        d_iso = ms_to_date_iso(int(st))
        per_day[d_iso]["heart_rate"].append({"timestamp": int(st), "value": bpm})
        per_day[d_iso]["band_updated_utc_ms"] = max(per_day[d_iso]["band_updated_utc_ms"], ts_ms)
        latest_band_ts = max(latest_band_ts, ts_ms)
        if ts_ms > latest_hr_ts:
            latest_hr_ts = ts_ms
            latest_hr_bpm = bpm

    # 2. SpO2
    spo2_records = (datasets.get("16_BLOOD_OXYGEN_SATURATION.json") or {}).get("records") or []
    for rec in spo2_records:
        st = rec.get("startTime")
        en = rec.get("endTime") or st
        if not isinstance(en, (int, float)):
            continue
        ts_ms = int(en)
        sat = None
        for sp in rec.get("samplePoints") or []:
            v = sp.get("value")
            if isinstance(v, dict):
                sat = safe_float(v.get("avgSaturation") or v.get("value"))
            else:
                sat = safe_float(v)
            if sat is not None and 0 < sat <= 100:
                break
        if sat is None:
            continue
        d_iso = ms_to_date_iso(ts_ms)
        per_day[d_iso]["spo2"].append({"timestamp": ts_ms, "value": sat})
        per_day[d_iso]["band_updated_utc_ms"] = max(per_day[d_iso]["band_updated_utc_ms"], ts_ms)
        latest_band_ts = max(latest_band_ts, ts_ms)

    # 3. Stress
    stress_records = (datasets.get("11_STRESS.json") or {}).get("records") or []
    for rec in stress_records:
        st = rec.get("startTime")
        en = rec.get("endTime") or st
        if not isinstance(en, (int, float)):
            continue
        ts_ms = int(en)
        score = None
        for sp in rec.get("samplePoints") or []:
            v = sp.get("value")
            if isinstance(v, dict):
                score = safe_float(v.get("score"))
            else:
                score = safe_float(v)
            if score is not None and 0 < score <= 100:
                break
        if score is None:
            continue
        d_iso = ms_to_date_iso(ts_ms)
        if ts_ms >= per_day[d_iso]["stress_ts"]:
            per_day[d_iso]["stress_ts"] = ts_ms
            per_day[d_iso]["stress"] = round(score)
        per_day[d_iso]["band_updated_utc_ms"] = max(per_day[d_iso]["band_updated_utc_ms"], ts_ms)
        latest_band_ts = max(latest_band_ts, ts_ms)

    # 4. Sleep sessions
    sleep_records = (datasets.get("9_PROFESSIONAL_SLEEP.json") or {}).get("records") or []
    sleep_sessions = build_sleep_sessions(sleep_records)
    latest_sleep_end = 0
    for sess in sleep_sessions:
        wake_iso = ms_to_date_iso(sess["session_end_time"])
        per_day[wake_iso]["sleep"].append(sess)
        per_day[wake_iso]["band_updated_utc_ms"] = max(
            per_day[wake_iso]["band_updated_utc_ms"], sess["session_end_time"]
        )
        latest_sleep_end = max(latest_sleep_end, sess["session_end_time"])

    # 5. Activity segments -> hourly steps
    act_segments = (datasets.get("ACTIVITY_SEGMENTS_ACTIVITY_SEGMENTS.json") or {}).get("records") or []
    for rec in act_segments:
        st = rec.get("startTime")
        en = rec.get("endTime") or st
        if not isinstance(st, (int, float)):
            continue
        d_iso = ms_to_date_iso(int(st))
        hour = ms_to_hour(int(st))
        seg_steps = 0
        for info in rec.get("sportBasicInfos") or []:
            s_val = safe_float(info.get("steps"))
            if s_val:
                seg_steps += round(s_val)
        if seg_steps > 0:
            per_day[d_iso]["hourly_steps"][hour] += seg_steps
        ts_ms = int(en if isinstance(en, (int, float)) else st)
        per_day[d_iso]["band_updated_utc_ms"] = max(per_day[d_iso]["band_updated_utc_ms"], ts_ms)
        latest_band_ts = max(latest_band_ts, ts_ms)

    # 6. Daily activity summaries
    for row in _extract_activity_rows(activity.get("steps.json")):
        d_iso = record_day_to_iso(row.get("recordDay", ""))
        val = safe_float(row.get("value"))
        if d_iso and val is not None and val >= 0:
            per_day[d_iso]["steps_total"] = max(per_day[d_iso]["steps_total"], round(val))

    for row in _extract_activity_rows(activity.get("distance.json")):
        d_iso = record_day_to_iso(row.get("recordDay", ""))
        val = safe_float(row.get("value"))
        if d_iso and val is not None and val >= 0:
            per_day[d_iso]["distance_m"] = round(val, 1)

    for row in _extract_activity_rows(activity.get("calorie.json")):
        d_iso = record_day_to_iso(row.get("recordDay", ""))
        kcal = safe_float(row.get("kcal"))
        if kcal is None:
            cal = safe_float(row.get("value"))
            kcal = cal / 1000.0 if cal is not None else None
        if d_iso and kcal is not None and kcal >= 0:
            per_day[d_iso]["active_kcal"] = round(kcal, 1)

    koma_base = cfg["koma_api_url"].rstrip("/")
    ingest_token = str(cfg.get("local_ingest_token") or cfg["ingest_token"])
    today_iso = dt.datetime.now(tz=TZ_SHANGHAI).strftime("%Y-%m-%d")
    posted_days = []
    last_hr_ts_ms = int((state or {}).get("last_hr_ts_ms") or 0)
    day_hashes: dict[str, str] = dict((state or {}).get("day_hashes") or {})
    hr_hashes = dict((state or {}).get("hr_hashes") or {})
    max_sent_hr_ts = last_hr_ts_ms
    skipped_days = 0

    for d_iso in sorted(per_day):
        bucket = per_day[d_iso]
        steps_list: list[dict] = []
        if bucket["steps_total"] > 0:
            steps_list.append({"total": bucket["steps_total"]})
        for h in sorted(bucket["hourly_steps"]):
            steps_list.append({"hour": h, "delta": bucket["hourly_steps"][h]})

        payload: dict = {"date": d_iso}
        if steps_list:
            payload["steps"] = steps_list
        # Rebuild changed five-minute windows, including late arrivals from earlier today.
        windows = defaultdict(dict)
        for item in bucket["heart_rate"]:
            ts = item["timestamp"]
            windows[str(ts // 300_000)][ts] = item
        known = dict(hr_hashes.get(d_iso, {}))
        changed = []
        for key, samples in windows.items():
            ordered = [samples[t] for t in sorted(samples)]
            digest = hashlib.sha256(json.dumps(ordered, sort_keys=True).encode()).hexdigest()
            if force_full or known.get(key) != digest:
                changed.extend(ordered)
                known[key] = digest
        if changed:
            payload["heart_rate"] = changed
            payload["hr_bucket_snapshot"] = True
            max_sent_hr_ts = max(max_sent_hr_ts, max(x["timestamp"] for x in changed))
        if bucket["spo2"]:
            bucket["spo2"].sort(key=lambda x: x["timestamp"])
            payload["spo2"] = bucket["spo2"]
        if bucket["stress"] is not None:
            payload["stress"] = {"value": bucket["stress"]}
        if bucket["sleep"]:
            payload["sleep"] = bucket["sleep"]
        if bucket["distance_m"] is not None:
            payload["distance_m"] = bucket["distance_m"]
        if bucket["active_kcal"] is not None:
            payload["active_calories"] = [{"calories": bucket["active_kcal"]}]
        if bucket["band_updated_utc_ms"] > 0:
            payload["band_updated_utc_ms"] = bucket["band_updated_utc_ms"]

        payload_hash = hashlib.sha256(
            # Hash the source snapshot, independent of the sliding upload window.
            json.dumps({**payload, "heart_rate": known, "hr_bucket_snapshot": True},
                       sort_keys=True, ensure_ascii=False).encode("utf-8")
        ).hexdigest()
        if not force_full and day_hashes.get(d_iso) == payload_hash:
            skipped_days += 1
            continue

        result = http_post_json(f"{koma_base}/api/health", ingest_token, payload, timeout=60)
        if not result.get("ok"):
            raise RuntimeError(f"Collector did not acknowledge {d_iso}")
        hr_hashes[d_iso] = known
        day_hashes[d_iso] = payload_hash
        posted_days.append(
            {"date": d_iso, "ok": True, "hr_count": len(payload.get("heart_rate", []))}
        )

    if state is not None:
        state["last_hr_ts_ms"] = max_sent_hr_ts
        state["day_hashes"] = day_hashes
        state["hr_hashes"] = hr_hashes

    today_steps = per_day[today_iso]["steps_total"] if today_iso in per_day else 0
    is_sleeping_now = latest_sleep_end > 0 and (now_ms - latest_sleep_end) < 15 * 60_000
    status_parts = []
    if is_sleeping_now:
        status_parts.append("睡眠中")
    if latest_hr_bpm is not None:
        status_parts.append(f"心率 {latest_hr_bpm} 次/分")
    if today_steps > 0:
        status_parts.append(f"{today_steps:,} 步")
    status_text = " · ".join(status_parts) if status_parts else "华为云同步"

    return {
        "posted_days": posted_days,
        "skipped_days": skipped_days,
        "latest_band_ts": latest_band_ts,
        "status_text": status_text,
    }


def resolve_sync_days(configured_days: int, first_sync: bool) -> int:
    if configured_days > 0:
        return configured_days
    now_hour = dt.datetime.now(tz=TZ_SHANGHAI).hour
    return 2 if (first_sync or now_hour < 2) else 1


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--once", action="store_true", help="Sync once and exit")
    parser.add_argument("--full", action="store_true", help="Force full upload ignoring local watermark")
    parser.add_argument(
        "--days",
        type=int,
        default=0,
        help="Days to pull (0 = auto: 2 on startup/00:00-02:00 CST, 1 otherwise)",
    )
    parser.add_argument("--interval", type=int, default=300, help="Polling interval in seconds")
    args = parser.parse_args()

    repo_root = Path(__file__).resolve().parents[1]
    cfg = load_config(repo_root)
    state = load_bridge_state(repo_root)

    if args.once:
        eff_days = resolve_sync_days(args.days, first_sync=True)
        out = sync_once(cfg, days=eff_days, state=state, force_full=args.full)
        save_bridge_state(repo_root, state)
        print(json.dumps(out, ensure_ascii=False), flush=True)
        return

    print(f"Huawei Health -> Koma bridge started (interval={args.interval}s)", flush=True)
    failures = 0
    first_sync = True
    while True:
        eff_days = resolve_sync_days(args.days, first_sync=first_sync)
        try:
            out = sync_once(cfg, days=eff_days, state=state, force_full=args.full)
            save_bridge_state(repo_root, state)
            failures = 0
            first_sync = False
            print(
                f"[{dt.datetime.now().strftime('%H:%M:%S')}] synced: {out.get('status_text')} "
                f"(days={eff_days}, posted={len(out.get('posted_days', []))}, skipped={out.get('skipped_days', 0)})",
                flush=True,
            )
        except (OSError, ValueError, RuntimeError, TypeError, KeyError, AttributeError) as exc:
            failures += 1
            print(f"[{dt.datetime.now().strftime('%H:%M:%S')}] sync error (days={eff_days}): {exc}", file=sys.stderr, flush=True)
        interval = max(60, args.interval)
        time.sleep(min(interval, 60 * 2 ** min(failures - 1, 6)) if failures else interval)


if __name__ == "__main__":
    main()

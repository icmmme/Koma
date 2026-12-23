import json
import os
import sqlite3
import subprocess
import tempfile
import time
import unittest
import urllib.request
import urllib.error
from pathlib import Path


COLLECTOR = Path(__file__).parent / "dist/collector.mjs"


def maintenance(db, *args, success=True):
    run = subprocess.run(["node", COLLECTOR, *args], env=dict(os.environ, KOMA_DB_PATH=str(db)),
                         capture_output=True, text=True, timeout=8)
    if (run.returncode == 0) != success:
        raise AssertionError(run.stderr or run.stdout)
    return run.stdout


class CollectorTest(unittest.TestCase):
    def test_replay_is_atomic_and_archive_cleanup_preserves_primary_data(self):
        with tempfile.TemporaryDirectory() as tmp:
            source, target = Path(tmp)/"legacy.db", Path(tmp)/"current.db"
            old = sqlite3.connect(source)
            old.execute("CREATE TABLE health_payloads(payload_json TEXT, received_utc_ms INTEGER)")
            sample = dict(date="2023-11-15", steps=[dict(total=800)],
                          heart_rate=[dict(timestamp=1700000000000, value=72)])
            old.executemany("INSERT INTO health_payloads VALUES (?,?)", [(json.dumps(sample),1),("bad",2)])
            old.commit()
            maintenance(target, "replay", source, success=False)
            db = sqlite3.connect(target)
            try:
                self.assertEqual(db.execute("SELECT count(*) FROM health_daily").fetchone()[0],0)
                old.execute("DELETE FROM health_payloads WHERE received_utc_ms=2")
                old.commit()
                for _ in range(2):
                    maintenance(target,"replay",source)
                self.assertEqual(db.execute("SELECT latest_bpm,sample_count FROM health_hr_buckets").fetchall(),[(72,1)])
                self.assertEqual(db.execute("SELECT count(*) FROM events").fetchone()[0],0)
                db.execute("INSERT INTO receipts VALUES ('pc','one',1)")
                db.executemany("INSERT INTO events VALUES (?, 'pc', ?, ?, 1, 2, '{}', ?)", [
                    ("website","browser","browser_tab",1), ("old","windows","heartbeat",1),
                    ("new","windows","activity",int(time.time()*1000)), ("other","custom","custom",1)])
                db.commit()
                maintenance(target, "prune-events", "0", "--apply", success=False)
                preview = json.loads(maintenance(target,"prune-events","30"))
                self.assertEqual(preview["events"],1)
                self.assertEqual(db.execute("SELECT count(*) FROM events").fetchone()[0],4)
                maintenance(target,"prune-events","30","--apply")
                self.assertEqual({r[0] for r in db.execute("SELECT event_id FROM events")},{"website","new","other"})
                self.assertEqual(db.execute("SELECT event_id FROM receipts").fetchone(),("one",))
                self.assertEqual(db.execute("SELECT steps FROM health_daily").fetchone(),(800,))
            finally:
                old.close()
                db.close()

    def test_roundtrip(self):
        with tempfile.TemporaryDirectory() as tmp:
            secret = "test-only-" * 4
            read_key = "test-read-" * 4
            base = "http://127.0.0.1:29854"
            path = Path(tmp)/"test.db"
            # Recreate the pre-upgrade table, including the old column order and stored values.
            db = sqlite3.connect(path)
            db.execute("""CREATE TABLE activity_segments(device_id TEXT, start_utc_ms INTEGER, end_utc_ms INTEGER,
                date_iso TEXT, app_name TEXT, title TEXT, category TEXT, plan_id TEXT NOT NULL DEFAULT '',
                plan_name TEXT NOT NULL DEFAULT '', is_idle INTEGER, is_blacklisted INTEGER, updated_utc_ms INTEGER,
                PRIMARY KEY(device_id,start_utc_ms))""")
            db.execute("INSERT INTO activity_segments VALUES ('pc',1700000000000,1700000000500,'2023-11-15',"
                       "'Code','','','legacy','archive',0,0,1)")
            db.commit()
            db.close()
            proc = subprocess.Popen(["node", COLLECTOR], env=dict(
                os.environ, KOMA_PORT="29854", KOMA_DB_PATH=str(path),
                KOMA_INGEST_TOKEN=secret, KOMA_READ_TOKEN=read_key, KOMA_PUBLIC="1"))
            def request(path, data=None, key=secret, headers=None):
                req = urllib.request.Request(base+path,
                    None if data is None else json.dumps(data).encode(),
                    {"Content-Type":"application/json", **(headers or {})})
                if key:
                    req.add_header("Authorization", "Bearer "+key)
                with urllib.request.urlopen(req,timeout=4) as response:
                    return json.load(response)
            try:
                time.sleep(.7)
                self.assertIsNone(proc.poll())
                with self.assertRaises(urllib.error.HTTPError) as error:
                    request("/api/private/day", key="wrong")
                self.assertEqual(error.exception.code,401)
                stamp = 1700000000000
                from datetime import datetime, timezone, timedelta
                day = datetime.fromtimestamp(stamp/1000, timezone(timedelta(hours=8))).date().isoformat()
                request("/api/heartbeat",dict(device_id="pc",utc_ms=stamp,current_title="secret window",
                    point_events=[dict(label="unlock",utc_ms=stamp,detail="secret point")]))
                event = dict(type="activity",client_event_id="one",start_utc_ms=stamp,end_utc_ms=stamp+1000,
                             app_name="Code",title="secret title")
                batch = dict(device_id="pc",events=[event,dict(type="location",client_event_id="two",utc_ms=stamp,lat=30,lng=115)])
                self.assertEqual(request("/v1/events/batch",batch)["accepted"],2)
                self.assertEqual(request("/v1/events/batch",batch)["duplicates"],2)
                timeline = request(f"/v1/timeline?from={stamp}&to={stamp+2000}")["segments"][0]
                self.assertNotIn("plan_name",timeline)
                self.assertEqual(timeline["end_utc_ms"],stamp+1000)
                db = sqlite3.connect(path)
                try:
                    self.assertEqual(db.execute("SELECT plan_id,plan_name FROM activity_segments").fetchone(),("legacy","archive"))
                finally:
                    db.close()
                retry = dict(event,client_event_id="different-id",plan_name="unused")
                self.assertEqual(request("/v1/events/batch",dict(device_id="pc",events=[retry]))["accepted"],1)
                self.assertEqual(len(request("/v1/events?event_type=activity")["events"]),1)
                request("/api/heartbeat",dict(device_id="pc",utc_ms=stamp+60000,current_title="secret window"))
                self.assertEqual(len(request("/v1/events?event_type=heartbeat")["events"]),1)
                new = dict(event,client_event_id="atomic", start_utc_ms=stamp+1000,end_utc_ms=stamp+2000)
                with self.assertRaises(urllib.error.HTTPError):
                    request("/v1/events/batch",dict(device_id="pc",events=[new,dict(type="bad",client_event_id="bad")]))
                self.assertEqual(len(request("/v1/events?event_type=activity")["events"]),1)
                for _ in range(2):
                    request("/api/health", dict(date=day,hr_bucket_snapshot=True,
                        heart_rate=[dict(timestamp=stamp,value=75)],steps=[dict(total=100)]))
                visit = dict(domain="example.org", start_utc_ms=stamp, end_utc_ms=stamp+5000,
                             media_playing=True, url="https://example.org/private")
                upload = dict(device_id="pc",events=[dict(visit,tab_id=123,window_id=456,reported_at_utc_ms=stamp)])
                self.assertEqual(request("/v1/browser/events",upload)["changed"],1)
                self.assertEqual(request("/v1/browser/events",upload)["changed"],0)
                upload["events"][0]["end_utc_ms"] += 1000
                self.assertEqual(request("/v1/browser/events",upload)["changed"],1)
                self.assertEqual(request("/v1/browser/events",upload)["changed"],0)
                self.assertEqual(request(f"/v1/browser/summary?from={stamp}&to={stamp+7000}")["sites"][0]["duration_ms"],6000)
                self.assertEqual(len(request("/v1/events?limit=1")["events"]),1)
                web = request("/v1/events?source=browser&device_id=pc&event_type=browser_tab")["events"]
                self.assertEqual(len(web),1)
                self.assertNotIn("private",web[0]["payload_json"])
                self.assertTrue({"tab_id","window_id","reported_at_utc_ms"}.isdisjoint(json.loads(web[0]["payload_json"])))
                for bad in [dict(visit,incognito=True),dict(visit,domain="example.org/x")]:
                    with self.assertRaises(urllib.error.HTTPError):
                        request("/v1/browser/events",dict(device_id="pc",events=[dict(visit,domain="changed.org"),bad]))
                summary = request(f"/v1/browser/summary?from={stamp+1000}&to={stamp+3000}")
                self.assertEqual(summary["sites"],[dict(domain="example.org",duration_ms=2000,audible_ms=2000)])
                self.assertNotIn("browser_segments",request("/api/public/day?date="+day))
                result = request("/api/private/day?date="+day)
                self.assertEqual(len(result["browser_segments"]),1)
                self.assertEqual(result["health"]["hr_latest"],75)
                self.assertEqual(result["health"]["steps"],100)
                self.assertEqual(len(result["locations"]),1)
                self.assertEqual(len(result["swimlanes"][0]["point_events"]),1)
                self.assertEqual(request("/api/private/overview?date="+day)["stats"]["day_total_ms"],1000)
                self.assertEqual(len(request("/v1/events?event_type=health")["events"]),1)
                self.assertNotIn("plan_name",result["swimlanes"][0]["segments"][0])
                self.assertEqual(request("/api/public/day?date="+day)["swimlanes"][0]["point_events"][0]["detail"],"")
                self.assertEqual(request("/api/public/day?date="+day)["locations"],[])
                journal_path = "/api/private/journal?date="+day
                with self.assertRaises(urllib.error.HTTPError) as error:
                    request(journal_path, key=None)
                self.assertEqual(error.exception.code,401)
                login = urllib.request.Request(base+"/v1/web/session", data=b"", headers={
                    "Authorization":"Bearer "+read_key, "X-Koma-Web":"1"})
                with urllib.request.urlopen(login, timeout=4) as response:
                    cookie = response.headers["Set-Cookie"].split(";",1)[0]
                session = {"Cookie":cookie,"X-Koma-Web":"1"}
                journal = request(journal_path,key=None,headers=session)
                self.assertEqual(journal["browser_segments"],result["browser_segments"])
                self.assertEqual(journal["locations"],result["locations"])
                self.assertEqual(journal["swimlanes"],result["swimlanes"])
                self.assertEqual(journal["health"],result["health"])
                self.assertEqual(journal["stats"]["day_total_ms"],1000)
                self.assertNotIn("hourly_activities",journal)
                self.assertNotIn("recent_activities",journal)
                self.assertEqual(request(journal_path+"&device_id=phone",key=read_key)["browser_segments"],[])
                with self.assertRaises(urllib.error.HTTPError) as error:
                    request("/api/activity",{},key=None,headers=session)
                self.assertEqual(error.exception.code,401)
                public = request("/api/public/journal?date="+day,key=None)
                self.assertNotIn("browser_segments",public)
                self.assertNotIn("example.org",json.dumps(public))
                self.assertNotIn("secret",json.dumps(public))
                self.assertTrue(public["location_redacted"])
                self.assertEqual(public["locations"],[])
                self.assertEqual(public["stats"],journal["stats"])
                midnight = int(datetime.fromisoformat("2025-01-02T00:00:00+08:00").timestamp()*1000)
                def span(lo,hi,app):
                    return dict(start_utc_ms=midnight+lo*60000,end_utc_ms=midnight+hi*60000,app_name=app)
                for device,segments in [("pc",[span(-5,65,"Weixin.exe"),dict(span(65,70,"Idle"),is_idle=True)]),
                                         ("phone",[span(55,75,"com.tencent.mm")])]:
                    for _ in range(2):
                        request("/api/activity", dict(device_id=device,segments=segments))
                day_view = request("/api/private/day?date=2025-01-02")
                self.assertEqual(day_view["app_breakdown"],[dict(app_name="微信",duration_ms=85*60000,pct=100)])
                self.assertEqual(day_view["activity_stats"]["active_ms"],75*60000)
                self.assertEqual(day_view["activity_stats"]["hourly_active_ms"][:2],[3600000,900000])
                self.assertEqual(request("/api/private/overview?date=2025-01-01")["stats"]["day_total_ms"],300000)
                filtered = request("/api/private/journal?date=2025-01-02&device_id=pc",key=read_key)
                self.assertEqual(filtered["stats"]["active_ms"],65*60000)
                self.assertEqual(filtered["stats"]["day_total_ms"],65*60000)
                self.assertEqual(filtered["stats"]["first_date"],day)
                self.assertEqual(filtered["stats"]["last_date"],"2025-01-02")
                self.assertEqual(filtered["swimlanes"][0]["segments"][0]["start_utc_ms"],midnight)
                hidden = dict(new, is_blacklisted=True, app_name="Vault", plan_name="Old plan",title="hidden window")
                self.assertEqual(request("/v1/events/batch",dict(device_id="pc",events=[hidden]))["accepted"],1)
                raw = request(f"/v1/events?event_type=activity&from={stamp+1000}&to={stamp+2000}")["events"]
                self.assertEqual(len(raw),1)
                self.assertNotRegex(raw[0]["payload_json"],"Vault|hidden window|Old plan")
                with self.assertRaises(urllib.error.HTTPError) as invalid:
                    request("/api/public/journal?date=2025-02-29",key=None)
                self.assertEqual(invalid.exception.code,400)
            finally:
                proc.terminate()
                proc.wait()


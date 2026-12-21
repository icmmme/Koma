import json
import os
import subprocess
import tempfile
import time
import unittest
import urllib.request
import urllib.error
from pathlib import Path


class CollectorTest(unittest.TestCase):
    def test_roundtrip(self):
        with tempfile.TemporaryDirectory() as tmp:
            secret = "test-only-" * 4
            proc = subprocess.Popen(["node", "server/dist/collector.mjs"], env=dict(
                os.environ, KOMA_PORT="29854", KOMA_DB_PATH=str(Path(tmp)/"test.db"),
                KOMA_INGEST_TOKEN=secret))
            def request(path, data=None, key=secret):
                req = urllib.request.Request("http://127.0.0.1:29854"+path,
                    None if data is None else json.dumps(data).encode(),
                    {"Authorization":"Bearer "+key, "Content-Type":"application/json"})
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
                request("/api/heartbeat",dict(device_id="pc",utc_ms=stamp,
                    point_events=[dict(label="unlock",utc_ms=stamp)]))
                event = dict(type="activity",client_event_id="one",start_utc_ms=stamp,end_utc_ms=stamp+1000,app_name="Code")
                batch = dict(device_id="pc",events=[event,dict(type="location",client_event_id="two",utc_ms=stamp,lat=30,lng=115)])
                self.assertEqual(request("/v1/events/batch",batch)["accepted"],2)
                self.assertEqual(request("/v1/events/batch",batch)["duplicates"],2)
                for _ in range(2):
                    request("/api/health", dict(date=day,hr_bucket_snapshot=True,
                        heart_rate=[dict(timestamp=stamp,value=75)],steps=[dict(total=100)]))
                visit = dict(domain="example.org", start_utc_ms=stamp, end_utc_ms=stamp+5000,
                             media_playing=True, url="https://example.org/private")
                upload = dict(device_id="pc",events=[visit])
                self.assertEqual(request("/v1/browser/events",upload)["changed"],1)
                self.assertEqual(request("/v1/browser/events",upload)["changed"],0)
                visit["end_utc_ms"] += 1000
                request("/v1/browser/events",upload)
                self.assertEqual(len(request("/v1/events?limit=1")["events"]),1)
                web = request("/v1/events?source=browser&device_id=pc&event_type=browser_tab")["events"]
                self.assertEqual(len(web),1)
                self.assertNotIn("private",web[0]["payload_json"])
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
                self.assertEqual(request("/api/public/day?date="+day)["locations"],[])
            finally:
                proc.terminate()
                proc.wait()


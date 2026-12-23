import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import huawei_health_bridge as bridge


class BridgeTest(unittest.TestCase):
    def test_ack_replay_late_sample_and_restart(self):
        cfg = dict(local_api_url="source", api_key="key", phone="phone",
                   koma_api_url="target", ingest_token="token")
        state = {}
        base = 1_800_000_000_000
        records = []
        posts = []
        ack = False

        def post(url, token, payload, timeout):
            if url == "source":
                return {"datasets": {"7_HEART_RATE.json": {"records": records}}}
            posts.append(payload)
            return {"ok": ack}

        def add(offset):
            records.append({"startTime": base + offset, "samplePoints": [{"value": 72}]})

        add(1000)
        add(901000)
        with patch.object(bridge, "http_post_json", post):
            with self.assertRaises(RuntimeError):
                bridge.sync_once(cfg, state=state)
            self.assertEqual(state, {})
            ack = True
            bridge.sync_once(cfg, state=state)
            self.assertEqual(posts[0], posts[1])
            with tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                (root / "cloud").mkdir()
                path = root / "cloud" / ".huawei-health-state.local.json"
                legacy = {**state, "last_hr_ts_ms": base + 901000}
                path.write_text(json.dumps(legacy), encoding="utf-8")
                state = bridge.load_bridge_state(root)
                bridge.save_bridge_state(root, state)
                self.assertNotIn("last_hr_ts_ms", json.loads(path.read_text(encoding="utf-8")))
                state = bridge.load_bridge_state(root)
            self.assertEqual(bridge.sync_once(cfg, state=state)["skipped_days"], 1)
            add(2000)
            bridge.sync_once(cfg, state=state)
            self.assertTrue(posts[-1]["hr_bucket_snapshot"])
            self.assertEqual([x["timestamp"] - base for x in posts[-1]["heart_rate"]], [1000, 2000])
            self.assertEqual(len(posts), 3)

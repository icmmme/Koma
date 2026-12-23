import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from contextlib import closing
from pathlib import Path

from import_history import import_history
from recovery import fresh_database


SERVER = Path(__file__).resolve().parent
DAY = "2024-01-01"
START = 1704067200000


class RecoveryTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.live = self.root / "live #1.db"
        self.backups = self.root / "backups"
        self.exports = self.root / "exports"
        self.exports.mkdir()
        self.target = self.root / "new.db"

    def command(self, script, *args, success=True):
        result = subprocess.run([sys.executable, SERVER / script, *args], capture_output=True, text=True,
                                env={**os.environ, "KOMA_DB_PATH": str(self.live), "KOMA_BACKUP_DIR": str(self.backups)})
        self.assertEqual(result.returncode == 0, success, result.stderr or result.stdout)

    def export(self, filename, data):
        (self.exports / filename).write_text(json.dumps(data), encoding="utf-8-sig")

    def test_online_backup_and_restore_keep_only_committed_wal_changes(self):
        with closing(sqlite3.connect(self.live)) as live:
            live.execute("PRAGMA journal_mode=WAL")
            live.execute("PRAGMA wal_autocheckpoint=0")
            live.execute("CREATE TABLE receipts(device_id TEXT, event_id TEXT, received_ms INTEGER, PRIMARY KEY(device_id,event_id))")
            live.execute("INSERT INTO receipts VALUES('pc','first',1)")
            live.commit()
            live.execute("INSERT INTO receipts VALUES('pc','pending',2)")
            self.command("koma-backup.py")
            snapshot, = self.backups.iterdir()
            if os.name == "posix":
                self.assertEqual(snapshot.stat().st_mode & 0o777, 0o600)
            self.command("koma-backup.py", "restore", snapshot, self.target)
        with closing(sqlite3.connect(self.target)) as db:
            self.assertEqual(db.execute("PRAGMA journal_mode").fetchone(), ("delete",))
            for migration in sorted((SERVER / "migrations").glob("*.sql")):
                db.executescript(migration.read_text(encoding="utf-8"))
            self.assertEqual(db.execute("SELECT event_id FROM receipts").fetchall(), [("first",)])
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute("INSERT INTO receipts VALUES('pc','first',3)")

    def test_failed_backup_never_creates_source_publishes_or_rotates(self):
        self.backups.mkdir()
        for i in range(15):
            (self.backups / f"koma-20000101-0000{i:02}.db").touch()
        before = set(self.backups.iterdir())
        self.command("koma-backup.py", success=False)
        self.assertFalse(self.live.exists())
        self.live.touch()
        self.command("koma-backup.py", success=False)
        with closing(sqlite3.connect(self.live)) as db:
            db.execute("CREATE TABLE readings(value INTEGER CHECK(value > 0))")
            db.execute("PRAGMA ignore_check_constraints=ON")
            db.execute("INSERT INTO readings VALUES(-1)")
            db.commit()
        self.command("koma-backup.py", "backup", success=False)
        self.command("koma-backup.py", "restore", self.live, self.target, success=False)
        self.assertFalse(self.target.exists())
        self.assertEqual(set(self.backups.iterdir()), before)

    def test_rotation_spares_manual_archives_and_active_files(self):
        self.backups.mkdir()
        with closing(sqlite3.connect(self.live)) as live:
            live.execute("CREATE TABLE readings(value INTEGER)")
        protected = {"koma-before-upgrade.db", "koma-20001332-000000.db", "koma-19990101-000001.db",
                     "koma-19990101-000001.db-wal", "other.db"}
        for name in protected:
            (self.backups / name).write_bytes(b"preserve")
        source_alias = self.backups / "koma-19990101-000000.db"
        os.link(self.live, source_alias)
        old = [self.backups / f"koma-20000101-0000{i:02}.db" for i in range(15)]
        for path in old:
            path.write_bytes(self.live.read_bytes())
        self.command("koma-backup.py", "backup")
        self.assertTrue(source_alias.samefile(self.live))
        for name in protected:
            self.assertEqual((self.backups / name).read_bytes(), b"preserve")
        self.assertEqual([p for p in old if p.exists()], old[2:])
        self.assertEqual(len(list(self.backups.iterdir())), len(protected) + 1 + 14)

    def test_targets_are_exclusive_even_if_a_file_appears_during_import(self):
        self.export(f"{DAY}.json", {"date": DAY, "mode": "private", "devices": [], "swimlanes": []})
        self.command("import_history.py", self.exports, self.live, success=False)
        self.assertFalse(self.live.exists())
        for suffix in ("", "-wal", "-shm", "-journal"):
            with self.subTest(suffix=suffix):
                existing = Path(str(self.target) + suffix)
                existing.write_bytes(b"preserve")
                with self.assertRaises(FileExistsError):
                    import_history(self.exports, self.target)
                self.assertEqual(existing.read_bytes(), b"preserve")
                existing.unlink()
                with self.assertRaises(FileExistsError):
                    with fresh_database(self.target) as db:
                        db.execute("CREATE TABLE readings(value INTEGER)")
                        existing.write_bytes(b"concurrent")
                self.assertEqual(existing.read_bytes(), b"concurrent")
                existing.unlink()
                self.assertFalse(self.target.exists())
        self.assertEqual(list(self.root.iterdir()), [self.exports])

    def test_private_day_import_without_health_file_survives_backup_restore(self):
        device = dict(device_id="pc", name="PC", platform="windows", last_seen_utc_ms=START,
                      battery_pct=None, is_charging=False, current_app="app", current_title="title",
                      is_idle=False, status="online")
        segment = dict(device_id="pc", start_utc_ms=START, end_utc_ms=START + 1000, app_name="app",
                       title="title", is_idle=False, is_blacklisted=False)
        point = dict(device_id="pc", id="p1", utc_ms=START, kind="unlock", label="hello", detail="private")
        location = dict(device_id="pc", id="l1", utc_ms=START, lat=1, lng=2, accuracy_m=3,
                        place_name="office", redacted_area="")
        browser = dict(device_id="pc", start_utc_ms=START, end_utc_ms=START + 500,
                       domain="example.com", browser="chrome.exe", media_playing=True, title="site")
        health = dict(steps=42, hourly_steps={"8": 42}, total_calories=120, hr_latest_utc_ms=START + 12,
                      hr_buckets=[dict(bucket_utc_ms=START, latest_bpm=72, avg_bpm=71.5, min_bpm=71, max_bpm=72)],
                      sleep=dict(start_utc_ms=START - 60000, end_utc_ms=START, duration_min=1))
        self.export(f"{DAY}.json", dict(date=DAY, mode="private", devices=[device], health=health,
                    swimlanes=[dict(segments=[segment], point_events=[point])], locations=[location],
                    browser_segments=[browser]))
        self.command("import_history.py", self.exports, self.target)
        self.command("koma-backup.py", "restore", self.target, self.live, success=False)
        self.assertFalse(self.live.exists())
        self.target.rename(self.live)
        self.command("koma-backup.py")
        snapshot, = self.backups.iterdir()
        self.command("koma-backup.py", "restore", snapshot, self.target)
        with closing(sqlite3.connect(self.target)) as db:
            self.assertEqual(db.execute("SELECT current_title FROM devices").fetchone(), ("title",))
            self.assertEqual(db.execute("SELECT app_name, category FROM activity_segments").fetchone(), ("app", ""))
            self.assertEqual(db.execute("SELECT detail FROM point_events").fetchone(), ("private",))
            self.assertEqual(db.execute("SELECT place_name FROM location_logs").fetchone(), ("office",))
            payload = db.execute("SELECT payload_json FROM events WHERE source='browser'").fetchone()[0]
            self.assertEqual(json.loads(payload)["domain"], "example.com")
            self.assertEqual(db.execute("SELECT steps, total_calories FROM health_daily").fetchone(), (42, 120))
            self.assertEqual(db.execute("SELECT latest_ts_utc_ms, avg_bpm FROM health_hr_buckets").fetchone(), (START + 12, 71.5))
            self.assertEqual(db.execute("SELECT duration_min FROM sleep_sessions").fetchone(), (1,))

    def test_old_days_combine_with_health_samples_and_health_only_dates(self):
        item = dict(device_id="pc", start_utc_ms=START, end_utc_ms=START + 1000, app_name="app", title="",
                    category="work", plan_name="obsolete", is_idle=False, is_blacklisted=False)
        self.export(f"{DAY}.json", dict(date=DAY, mode="private", devices=[], swimlanes=[dict(segments=[item])],
                    health=dict(steps=8, hr_buckets=[dict(bucket_utc_ms=START, latest_bpm=60),
                                                     dict(bucket_utc_ms=START + 300000, latest_bpm=65)])))
        sample = dict(ts="2024-01-01T00:00:12.123Z", bpm=61, avg_bpm=60.5, min_bpm=60, max_bpm=61)
        session = dict(start_utc_ms=START, end_utc_ms=START + 60000, duration_min=1, source="band")
        self.export("health.json", [dict(date=DAY, steps=dict(total=12), heart_rate=dict(samples=[sample], resting=55)),
                                    dict(date="2024-01-02", steps=dict(total=10), sleep_sessions=[session])])
        self.command("import_history.py", self.exports, self.target)
        with closing(sqlite3.connect(self.target)) as db:
            self.assertEqual(db.execute("SELECT category FROM activity_segments").fetchone(), ("work",))
            self.assertEqual(db.execute("SELECT steps, resting_hr FROM health_daily ORDER BY date_iso").fetchall(),
                             [(12, 55), (10, None)])
            self.assertEqual(db.execute("SELECT latest_ts_utc_ms, latest_bpm FROM health_hr_buckets ORDER BY bucket_utc_ms").fetchall(),
                             [(START + 12123, 61), (START + 300000, 65)])
            self.assertEqual(db.execute("SELECT source FROM sleep_sessions").fetchone(), ("band",))

    def test_bad_export_after_valid_day_leaves_no_database_or_temporary_files(self):
        self.export(f"{DAY}.json", dict(date=DAY, mode="private", devices=[], swimlanes=[], health={"steps": 5}))
        self.export("2024-01-02.json", dict(date="2024-01-02", mode="public"))
        with self.assertRaises(ValueError):
            import_history(self.exports, self.target)
        self.assertEqual(list(self.root.iterdir()), [self.exports])

#!/usr/bin/env python3
"""Online SQLite backup for the Koma collector."""
import os
import sqlite3
import time
from pathlib import Path

source = Path(os.environ.get("KOMA_DB_PATH", "/var/lib/koma/collector.db"))
target_dir = Path(os.environ.get("KOMA_BACKUP_DIR", "/var/lib/koma/backups"))
target_dir.mkdir(parents=True, exist_ok=True)
target = target_dir / f"koma-{time.strftime('%Y%m%d-%H%M%S')}.db"
src = sqlite3.connect(source)
dst = sqlite3.connect(target)
try:
    with dst:
        src.backup(dst)
finally:
    dst.close()
    src.close()
target.chmod(0o600)
for old in sorted(target_dir.glob("koma-*.db"))[:-14]:
    old.unlink(missing_ok=True)

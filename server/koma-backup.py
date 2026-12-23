#!/usr/bin/env python3
"""Online SQLite backup for the Koma Collector and restore to a new file."""
import argparse
import datetime as dt
import os
import re
import sqlite3
from contextlib import closing
from pathlib import Path

from recovery import collector_path, fresh_database, has_sidecars


KEEP = 14
SNAPSHOT = re.compile(r"koma-([0-9]{8}-[0-9]{6})(?:-([0-9]{6}))?\.db")


def copy_database(source, target):
    # mode=ro includes committed WAL pages and never initializes a missing file.
    uri = source.as_uri() + "?mode=ro"
    with closing(sqlite3.connect(uri, uri=True)) as src:
        if not src.execute("PRAGMA page_count").fetchone()[0]:
            raise sqlite3.DatabaseError(f"Empty SQLite source: {source}")
        with fresh_database(target) as dst:
            src.backup(dst)


def rotate(latest, source):
    snapshots = []
    for path in latest.parent.iterdir():
        match = SNAPSHOT.fullmatch(path.name)
        if not match or path == latest or path.is_symlink() or not path.is_file():
            continue
        try:
            stamp = dt.datetime.strptime(match[1], "%Y%m%d-%H%M%S")
        except ValueError:
            continue
        if not path.samefile(source) and not has_sidecars(path):
            snapshots.append((stamp, match[2] or "000000", path))
    # Always retain the newly published snapshot, even if the clock moved back.
    for _, _, path in sorted(snapshots, reverse=True)[KEEP - 1:]:
        path.unlink(missing_ok=True)


def backup():
    source = collector_path().resolve(strict=True)
    folder = Path(os.environ.get("KOMA_BACKUP_DIR", "/var/lib/koma/backups"))
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    target = folder / dt.datetime.now().strftime("koma-%Y%m%d-%H%M%S-%f.db")
    copy_database(source, target)
    rotate(target, source)
    return target


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command")
    commands.add_parser("backup", help="Back up KOMA_DB_PATH to KOMA_BACKUP_DIR (default)")
    restore = commands.add_parser("restore", help="Copy a snapshot to a fresh, inactive database path")
    restore.add_argument("source", type=Path)
    restore.add_argument("target", type=Path)
    args = parser.parse_args()
    try:
        if args.command == "restore":
            copy_database(args.source.resolve(strict=True), args.target)
            print(args.target)
        else:
            print(backup())
    except (OSError, ValueError, sqlite3.Error) as error:
        parser.error(str(error))


if __name__ == "__main__":
    main()

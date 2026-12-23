"""Create standalone SQLite files without replacing existing databases."""
import os
import sqlite3
from contextlib import closing, contextmanager
from pathlib import Path
from tempfile import TemporaryDirectory


SIDECARS = ("-wal", "-shm", "-journal")


def collector_path():
    return Path(os.environ.get("KOMA_DB_PATH", "/var/lib/koma/collector.db"))


def has_sidecars(path):
    return any(os.path.lexists(str(path) + suffix) for suffix in SIDECARS)


def require_new_target(target):
    if target.resolve() == collector_path().resolve() or target.name.lower().endswith(SIDECARS):
        raise ValueError(f"Refusing Collector or SQLite sidecar path: {target}")
    if os.path.lexists(target) or has_sidecars(target):
        raise FileExistsError(f"Database or SQLite sidecar already exists: {target}")


@contextmanager
def fresh_database(target):
    """Publish only a closed, checked single file on the target filesystem."""
    require_new_target(target)
    with TemporaryDirectory(dir=target.parent, prefix=".koma-") as folder:
        stage = Path(folder) / "staging.db"
        with closing(sqlite3.connect(stage)) as db:
            with db:
                yield db
            # Online backup can copy WAL mode from the live Collector.
            if db.execute("PRAGMA journal_mode=DELETE").fetchone()[0] != "delete":
                raise sqlite3.DatabaseError("Cannot make a standalone SQLite file")
            result = db.execute("PRAGMA integrity_check").fetchone()[0]
            if result != "ok":
                raise sqlite3.DatabaseError(f"SQLite integrity check failed: {result}")
        stage.chmod(0o600)
        require_new_target(target)
        # A concurrent creator wins even between the last check and publication.
        os.link(stage, target)

-- The running actor owns this one interval. It becomes history only on close
-- or when a replacement actor consumes it after an interruption.
CREATE TABLE IF NOT EXISTS capture_checkpoint (
    singleton INTEGER PRIMARY KEY DEFAULT 1 CHECK (singleton = 1),
    start_utc_ms INTEGER NOT NULL,
    end_utc_ms INTEGER NOT NULL,
    start_mono_ms INTEGER NOT NULL,
    end_mono_ms INTEGER NOT NULL,
    process_name TEXT,
    title TEXT,
    category TEXT NOT NULL,
    rule_id TEXT,
    is_blacklisted INTEGER NOT NULL,
    is_idle INTEGER NOT NULL,
    CHECK (is_blacklisted = 0 OR (process_name IS NULL AND title IS NULL AND rule_id IS NULL))
) WITHOUT ROWID;

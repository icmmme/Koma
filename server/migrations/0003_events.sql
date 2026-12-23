-- Keep upload acknowledgements independent of the event archive.
CREATE TABLE IF NOT EXISTS receipts (
  device_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  received_ms INTEGER NOT NULL,
  PRIMARY KEY (device_id, event_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS events (
  event_id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  source TEXT NOT NULL,
  event_type TEXT NOT NULL,
  start_utc_ms INTEGER,
  end_utc_ms INTEGER,
  payload_json TEXT NOT NULL,
  received_utc_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS events_time_idx ON events(start_utc_ms, end_utc_ms);
CREATE INDEX IF NOT EXISTS events_source_time ON events(source, start_utc_ms);

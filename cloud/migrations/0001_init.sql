-- Koma 24h Personal Monitoring Hub - Initial D1 Schema

CREATE TABLE IF NOT EXISTS devices (
  device_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  platform TEXT NOT NULL,
  last_seen_utc_ms INTEGER NOT NULL,
  battery_pct INTEGER,
  is_charging INTEGER NOT NULL DEFAULT 0,
  current_app TEXT NOT NULL DEFAULT '',
  current_title TEXT NOT NULL DEFAULT '',
  is_idle INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'online',
  updated_utc_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS activity_segments (
  device_id TEXT NOT NULL,
  start_utc_ms INTEGER NOT NULL,
  end_utc_ms INTEGER NOT NULL,
  date_iso TEXT NOT NULL,
  app_name TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '',
  plan_id TEXT NOT NULL DEFAULT '',
  plan_name TEXT NOT NULL DEFAULT '',
  is_idle INTEGER NOT NULL DEFAULT 0,
  is_blacklisted INTEGER NOT NULL DEFAULT 0,
  updated_utc_ms INTEGER NOT NULL,
  PRIMARY KEY (device_id, start_utc_ms)
);

CREATE INDEX IF NOT EXISTS idx_activity_date_device
  ON activity_segments (date_iso, device_id, start_utc_ms);

CREATE TABLE IF NOT EXISTS point_events (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  date_iso TEXT NOT NULL,
  utc_ms INTEGER NOT NULL,
  kind TEXT NOT NULL,
  label TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  created_utc_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_point_events_date
  ON point_events (date_iso, device_id, utc_ms);

CREATE TABLE IF NOT EXISTS health_daily (
  date_iso TEXT PRIMARY KEY,
  steps INTEGER NOT NULL DEFAULT 0,
  hourly_steps_json TEXT NOT NULL DEFAULT '{}',
  active_calories REAL,
  total_calories REAL,
  distance_m REAL,
  resting_hr INTEGER,
  spo2_latest REAL,
  spo2_utc_ms INTEGER,
  stress_latest INTEGER,
  band_battery_pct INTEGER,
  band_updated_utc_ms INTEGER,
  workouts_json TEXT NOT NULL DEFAULT '[]',
  updated_utc_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS health_hr_buckets (
  date_iso TEXT NOT NULL,
  bucket_utc_ms INTEGER NOT NULL,
  latest_ts_utc_ms INTEGER NOT NULL,
  latest_bpm INTEGER NOT NULL,
  avg_bpm REAL NOT NULL,
  min_bpm INTEGER NOT NULL,
  max_bpm INTEGER NOT NULL,
  sample_count INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (date_iso, bucket_utc_ms)
);

CREATE INDEX IF NOT EXISTS idx_hr_date
  ON health_hr_buckets (date_iso, bucket_utc_ms);

CREATE TABLE IF NOT EXISTS sleep_sessions (
  wake_date_iso TEXT NOT NULL,
  start_utc_ms INTEGER NOT NULL,
  end_utc_ms INTEGER NOT NULL,
  duration_min INTEGER NOT NULL,
  deep_min INTEGER NOT NULL DEFAULT 0,
  light_min INTEGER NOT NULL DEFAULT 0,
  rem_min INTEGER NOT NULL DEFAULT 0,
  awake_min INTEGER NOT NULL DEFAULT 0,
  score INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'band-health-sync',
  stages_json TEXT NOT NULL DEFAULT '[]',
  updated_utc_ms INTEGER NOT NULL,
  PRIMARY KEY (wake_date_iso, start_utc_ms)
);

CREATE INDEX IF NOT EXISTS idx_sleep_wake_date
  ON sleep_sessions (wake_date_iso, end_utc_ms);

CREATE TABLE IF NOT EXISTS location_logs (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  date_iso TEXT NOT NULL,
  utc_ms INTEGER NOT NULL,
  lat REAL,
  lng REAL,
  accuracy_m REAL,
  place_name TEXT NOT NULL DEFAULT '',
  redacted_area TEXT NOT NULL DEFAULT '',
  created_utc_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_location_date
  ON location_logs (date_iso, utc_ms);

-- Dates on stored rows denote the start only. Seek by interval endpoints for
-- overnight activity and the first and last day covered by existing history.
CREATE INDEX IF NOT EXISTS idx_activity_end_start ON activity_segments (end_utc_ms, start_utc_ms);
CREATE INDEX IF NOT EXISTS idx_activity_start ON activity_segments (start_utc_ms);

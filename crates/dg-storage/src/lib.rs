//! SQLite storage for Koma activity and capture checkpoints.

#![forbid(unsafe_code)]

use dg_core::{MonoMs, RawEvent, RawEventKind, Redacted, RulesConfig, Segment, SideEffect, UtcMs};
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::Serialize;
use std::fs::{self, File};
use std::io::{BufWriter, Write};
use std::path::Path;
use std::time::{Duration, Instant};
use thiserror::Error;
use tracing::debug;

const SQLITE_BUSY_TIMEOUT: Duration = Duration::from_secs(5);

const MIGRATIONS: &[(&str, &str)] = &[
    (
        "0001_init",
        include_str!("../../../migrations/0001_init.sql"),
    ),
    (
        "0006_capture_checkpoint",
        include_str!("../../../migrations/0006_capture_checkpoint.sql"),
    ),
];

#[derive(Debug, Error)]
pub enum StorageError {
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("json serialization error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("corrupted database value: {0}")]
    InvalidData(String),
}

pub struct Storage {
    conn: Connection,
}

impl Storage {
    pub fn read_transaction(&self) -> Result<rusqlite::Transaction<'_>, StorageError> {
        Ok(self.conn.unchecked_transaction()?)
    }

    /// Bound recorded history with two index lookups, excluding the live interval.
    pub fn segment_span(&self) -> Result<Option<(UtcMs, UtcMs)>, StorageError> {
        Ok(self.conn.query_row(
            "SELECT (SELECT min(start_utc_ms) FROM segment), (SELECT max(end_utc_ms) FROM segment)",
            [],
            |row| {
                let start: Option<i64> = row.get(0)?;
                let end: Option<i64> = row.get(1)?;
                Ok(start.zip(end).map(|(a, b)| (UtcMs(a), UtcMs(b))))
            },
        )?)
    }

    /// Open (or create) the SQLite database at `path`, configure WAL mode, and run migrations.
    pub fn open(path: &Path) -> Result<Self, StorageError> {
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)?;
            }
        }
        let conn = Connection::open(path)?;
        conn.busy_timeout(SQLITE_BUSY_TIMEOUT)?;
        let storage = Self { conn };
        storage.configure_and_migrate()?;
        Ok(storage)
    }

    /// Open an in-memory SQLite database (intended for unit/integration tests).
    pub fn open_in_memory() -> Result<Self, StorageError> {
        let conn = Connection::open_in_memory()?;
        conn.busy_timeout(SQLITE_BUSY_TIMEOUT)?;
        let storage = Self { conn };
        storage.configure_and_migrate()?;
        Ok(storage)
    }

    fn configure_and_migrate(&self) -> Result<(), StorageError> {
        // Two first opens can race to upgrade the journal. SQLite may return
        // BUSY immediately on that lock upgrade, bypassing its busy handler.
        let deadline = Instant::now() + SQLITE_BUSY_TIMEOUT;
        loop {
            match self.conn.execute_batch("PRAGMA journal_mode = WAL;") {
                Err(err)
                    if err.sqlite_error_code() == Some(rusqlite::ErrorCode::DatabaseBusy)
                        && Instant::now() < deadline =>
                {
                    std::thread::sleep(Duration::from_millis(10));
                }
                result => break result?,
            }
        }
        self.conn.execute_batch("PRAGMA synchronous = NORMAL;")?;

        // Serialize both the version check and the DDL, including bootstrap.
        let tx = Transaction::new_unchecked(&self.conn, TransactionBehavior::Immediate)?;
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS schema_migrations (
                version TEXT PRIMARY KEY,
                applied_at_ms INTEGER NOT NULL
            );",
        )?;

        for &(version, sql) in MIGRATIONS {
            let applied: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE version = ?1)",
                params![version],
                |row| row.get(0),
            )?;

            if !applied {
                tx.execute_batch(sql)?;
                tx.execute(
                    "INSERT INTO schema_migrations (version, applied_at_ms) VALUES (?1, strftime('%s','now') * 1000)",
                    params![version],
                )?;
                debug!(version, "applied migration");
            }
        }
        tx.commit()?;
        Ok(())
    }

    /// Commit all database effects of one actor turn together. Idle probes are
    /// dispatched by the actor only after this transaction succeeds.
    pub fn persist_capture(
        &self,
        effects: &[SideEffect],
        active: Option<&Segment>,
    ) -> Result<(), StorageError> {
        let tx = self.conn.unchecked_transaction()?;
        for effect in effects {
            match effect {
                SideEffect::PersistRawEvent(ev) => {
                    self.append_raw_event(ev)?;
                }
                SideEffect::PersistSegment(seg) => {
                    self.insert_segment(seg)?;
                }
                SideEffect::ProbeIdleContext { .. } => {}
            }
        }
        if let Some(seg) = active {
            self.write_segment(
                "INSERT OR REPLACE INTO capture_checkpoint (
                    start_utc_ms, end_utc_ms, start_mono_ms, end_mono_ms,
                    process_name, title, category, rule_id, is_blacklisted, is_idle
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                seg,
            )?;
        } else {
            tx.execute("DELETE FROM capture_checkpoint", [])?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Only the capture actor may consume the checkpoint. Opening a reader
    /// while capture is running must never close the current activity.
    pub fn recover_capture(&self, rules: &RulesConfig) -> Result<(), StorageError> {
        let tx = self.conn.unchecked_transaction()?;
        let checkpoint = tx
            .query_row(
                "DELETE FROM capture_checkpoint RETURNING
                    start_utc_ms, end_utc_ms, start_mono_ms, end_mono_ms,
                    process_name, title, category, rule_id, is_blacklisted, is_idle",
                [],
                segment_from_row,
            )
            .optional()?;
        if let Some(mut seg) = checkpoint.filter(|s| s.duration_ms() > 0) {
            seg.apply_blacklist(rules);
            self.insert_segment(&seg)?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn append_raw_event(&self, ev: &RawEvent) -> Result<i64, StorageError> {
        let title_str = ev.title.as_ref().map(|t| t.expose().as_str());
        let meta_str = ev.metadata_json.as_ref().map(|m| m.expose().as_str());
        self.conn.execute(
            "INSERT INTO raw_event (utc_ms, mono_ms, kind, process_name, title, metadata_json, is_blacklisted)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                ev.utc_ms.as_i64(),
                i64::try_from(ev.mono_ms.as_u64()).unwrap_or(i64::MAX),
                ev.kind.as_str(),
                ev.process_name.as_deref(),
                title_str,
                meta_str,
                i32::from(ev.is_blacklisted),
            ],
        )?;
        Ok(self.conn.last_insert_rowid())
    }

    pub fn query_raw_events_between(
        &self,
        range_start: UtcMs,
        range_end: UtcMs,
    ) -> Result<Vec<RawEvent>, StorageError> {
        let mut stmt = self.conn.prepare(
            "SELECT utc_ms, mono_ms, kind, process_name, title, metadata_json, is_blacklisted
             FROM raw_event
             WHERE utc_ms >= ?1 AND utc_ms < ?2
             ORDER BY id ASC",
        )?;

        let rows = stmt.query_map(params![range_start.as_i64(), range_end.as_i64()], |row| {
            let utc_ms = UtcMs::new(row.get(0)?);
            let mono_raw: i64 = row.get(1)?;
            let kind_str: String = row.get(2)?;
            let process_name: Option<String> = row.get(3)?;
            let title_raw: Option<String> = row.get(4)?;
            let meta_raw: Option<String> = row.get(5)?;
            let is_blacklisted: i32 = row.get(6)?;

            Ok((
                utc_ms,
                mono_raw,
                kind_str,
                process_name,
                title_raw,
                meta_raw,
                is_blacklisted,
            ))
        })?;

        let mut out = Vec::new();
        for item in rows {
            let (utc_ms, mono_raw, kind_str, process_name, title_raw, meta_raw, is_blacklisted) =
                item?;
            let kind = RawEventKind::from_db_str(&kind_str).ok_or_else(|| {
                StorageError::InvalidData(format!("unknown raw_event kind '{kind_str}'"))
            })?;
            out.push(RawEvent {
                utc_ms,
                mono_ms: MonoMs::new(u64::try_from(mono_raw).unwrap_or(0)),
                kind,
                process_name,
                title: title_raw.map(Redacted::new),
                metadata_json: meta_raw.map(Redacted::new),
                is_blacklisted: is_blacklisted != 0,
            });
        }
        Ok(out)
    }

    pub fn insert_segment(&self, seg: &Segment) -> Result<i64, StorageError> {
        self.write_segment(
            "INSERT INTO segment (
                start_utc_ms, end_utc_ms, start_mono_ms, end_mono_ms,
                process_name, title, category, rule_id, is_blacklisted, is_idle
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            seg,
        )?;
        Ok(self.conn.last_insert_rowid())
    }

    fn write_segment(&self, sql: &str, seg: &Segment) -> Result<(), StorageError> {
        self.conn.prepare_cached(sql)?.execute(params![
            seg.start_utc_ms.as_i64(),
            seg.end_utc_ms.as_i64(),
            i64::try_from(seg.start_mono_ms.as_u64()).unwrap_or(i64::MAX),
            i64::try_from(seg.end_mono_ms.as_u64()).unwrap_or(i64::MAX),
            seg.process_name.as_deref(),
            seg.title.as_ref().map(|t| t.expose().as_str()),
            seg.category.as_str(),
            seg.rule_id.as_deref(),
            i32::from(seg.is_blacklisted),
            i32::from(seg.is_idle),
        ])?;
        Ok(())
    }

    /// Query all segments whose `[start_utc_ms, end_utc_ms)` overlaps `[range_start, range_end)`.
    pub fn query_segments_between(
        &self,
        range_start: UtcMs,
        range_end: UtcMs,
    ) -> Result<Vec<Segment>, StorageError> {
        let mut stmt = self.conn.prepare(
            "SELECT start_utc_ms, end_utc_ms, start_mono_ms, end_mono_ms,
                    process_name, title, category, rule_id, is_blacklisted, is_idle
             FROM segment
             WHERE end_utc_ms > ?1 AND start_utc_ms < ?2
             ORDER BY start_utc_ms ASC",
        )?;

        let rows = stmt.query_map(
            params![range_start.as_i64(), range_end.as_i64()],
            segment_from_row,
        )?;

        let mut out = Vec::new();
        for item in rows {
            out.push(item?);
        }
        Ok(out)
    }

    /// Export all recorded segments as redacted JSONL (never writes plaintext titles)
    /// for offline replay and regression evaluation.
    pub fn export_redacted_jsonl(&self, out_path: &Path) -> Result<usize, StorageError> {
        if let Some(parent) = out_path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)?;
            }
        }
        let segments = self.query_segments_between(UtcMs::new(i64::MIN), UtcMs::new(i64::MAX))?;
        let file = File::create(out_path)?;
        let mut writer = BufWriter::new(file);
        let mut count = 0_usize;

        for seg in &segments {
            let (title_hash, title_len) = match &seg.title {
                Some(t) => (Some(fnv1a_hex(t.expose().as_bytes())), t.len()),
                None => (None, 0),
            };
            let record = RedactedSegmentRecord {
                start_utc_ms: seg.start_utc_ms.as_i64(),
                end_utc_ms: seg.end_utc_ms.as_i64(),
                duration_ms: seg.duration_ms(),
                process_name: seg.process_name.as_deref(),
                title_hash,
                title_len,
                category: &seg.category,
                rule_id: seg.rule_id.as_deref(),
                is_blacklisted: seg.is_blacklisted,
                is_idle: seg.is_idle,
            };
            serde_json::to_writer(&mut writer, &record)?;
            writer.write_all(b"\n")?;
            count = count.saturating_add(1);
        }
        writer.flush()?;
        Ok(count)
    }

    pub fn count_raw_events(&self) -> Result<i64, StorageError> {
        let c: i64 = self
            .conn
            .query_row("SELECT COUNT(*) FROM raw_event", [], |r| r.get(0))?;
        Ok(c)
    }

    /// Remove expired raw events and clear titles of fully expired segments, keeping durations.
    ///
    /// A `retention_days` of `0` disables purging and returns `Ok(0)` without modifying data.
    pub fn purge_expired_details(
        &self,
        retention_days: u32,
        cutoff_utc_ms: UtcMs,
    ) -> Result<usize, StorageError> {
        if retention_days == 0 {
            return Ok(0);
        }
        let cutoff = cutoff_utc_ms.as_i64();
        let tx = self.conn.unchecked_transaction()?;
        let deleted_raw_events =
            tx.execute("DELETE FROM raw_event WHERE utc_ms < ?1", params![cutoff])?;
        let redacted_segments = tx.execute(
            "UPDATE segment
             SET title = NULL
             WHERE start_utc_ms < ?1 AND end_utc_ms <= ?1 AND title IS NOT NULL",
            params![cutoff],
        )?;
        tx.commit()?;
        Ok(deleted_raw_events.saturating_add(redacted_segments))
    }
}

fn segment_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Segment> {
    Ok(Segment {
        start_utc_ms: UtcMs(row.get(0)?),
        end_utc_ms: UtcMs(row.get(1)?),
        start_mono_ms: MonoMs(u64::try_from(row.get::<_, i64>(2)?).unwrap_or(0)),
        end_mono_ms: MonoMs(u64::try_from(row.get::<_, i64>(3)?).unwrap_or(0)),
        process_name: row.get(4)?,
        title: row.get::<_, Option<String>>(5)?.map(Redacted::new),
        category: row.get(6)?,
        rule_id: row.get(7)?,
        is_blacklisted: row.get(8)?,
        is_idle: row.get(9)?,
    })
}

#[derive(Serialize)]
struct RedactedSegmentRecord<'a> {
    start_utc_ms: i64,
    end_utc_ms: i64,
    duration_ms: u64,
    process_name: Option<&'a str>,
    title_hash: Option<String>,
    title_len: usize,
    category: &'a str,
    rule_id: Option<&'a str>,
    is_blacklisted: bool,
    is_idle: bool,
}

fn fnv1a_hex(bytes: &[u8]) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in bytes {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{hash:016x}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use dg_core::{replay_raw_events, summarize_day};

    #[test]
    fn segment_span_uses_both_extrema_regardless_of_insert_order() -> Result<(), StorageError> {
        let storage = Storage::open_in_memory()?;
        assert_eq!(storage.segment_span()?, None);
        storage.conn.execute_batch(
            "INSERT INTO segment (start_utc_ms,end_utc_ms,start_mono_ms,end_mono_ms,category)
             VALUES (20,30,2,3,'a'), (10,15,0,1,'b'), (22,25,4,5,'c');",
        )?;
        assert_eq!(storage.segment_span()?, Some((UtcMs(10), UtcMs(30))));
        Ok(())
    }

    #[test]
    fn migration_failure_rolls_back_schema_and_version_rows() -> Result<(), StorageError> {
        let storage = Storage {
            conn: Connection::open_in_memory()?,
        };
        storage.conn.execute_batch(
            "CREATE TABLE schema_migrations (version TEXT PRIMARY KEY, applied_at_ms INTEGER);
             CREATE TRIGGER fail_migration BEFORE INSERT ON schema_migrations
             WHEN NEW.version = '0006_capture_checkpoint'
             BEGIN SELECT RAISE(ABORT, 'write failed'); END;",
        )?;
        assert!(storage.configure_and_migrate().is_err());
        let versions: i64 =
            storage
                .conn
                .query_row("SELECT count(*) FROM schema_migrations", [], |row| {
                    row.get(0)
                })?;
        assert_eq!(versions, 0);
        let tables: i64 = storage.conn.query_row(
            "SELECT count(*) FROM sqlite_schema WHERE name IN ('raw_event','segment','capture_checkpoint')",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(tables, 0);
        storage.conn.execute_batch("DROP TRIGGER fail_migration")?;
        storage.configure_and_migrate()?;
        storage.recover_capture(&RulesConfig::default())?;
        assert_eq!(storage.segment_span()?, None);
        let legacy_tables: usize = storage.conn.query_row(
            "SELECT count(*) FROM sqlite_schema WHERE name IN ('plan','auto_attribution','outbound_log')",
            [], |row| row.get(0),
        )?;
        assert_eq!(legacy_tables, 0);
        Ok(())
    }

    #[test]
    fn concurrent_opens_preserve_partial_0005_and_install_checkpoint() -> Result<(), StorageError> {
        let dir = std::env::temp_dir().join(format!(
            "dg-partial-upgrade-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_micros()
        ));
        fs::create_dir_all(&dir)?;
        let path = dir.join("partial.db");
        {
            let conn = Connection::open(&path)?;
            conn.execute_batch(
                "CREATE TABLE schema_migrations (version TEXT PRIMARY KEY, applied_at_ms INTEGER);",
            )?;
            conn.execute_batch(include_str!("../../../migrations/0001_init.sql"))?;
            conn.execute_batch(
                "INSERT INTO schema_migrations VALUES ('0001_init', 0), ('0002_stage1_ledger', 0),
                    ('0003_stage3_outbound_and_budget', 0), ('0004_daily_plan_totals', 0);
                 CREATE TABLE plan (id TEXT PRIMARY KEY, name TEXT);
                 CREATE TABLE auto_attribution (id INTEGER PRIMARY KEY, evidence TEXT);
                 INSERT INTO auto_attribution VALUES (1, 'original evidence');
                 -- The released client stopped between the two ALTERs in 0005.
                 ALTER TABLE plan ADD COLUMN daily_target_ms INTEGER;
                 INSERT INTO plan VALUES ('p', 'original', 60000);
                 INSERT INTO segment(start_utc_ms,end_utc_ms,start_mono_ms,end_mono_ms,category)
                    VALUES (10,20,0,10,'work');",
            )?;
        }
        let barrier = std::sync::Barrier::new(4);
        std::thread::scope(|scope| -> Result<(), StorageError> {
            let mut workers = Vec::with_capacity(4);
            for _ in 0..4 {
                workers.push(scope.spawn(|| {
                    barrier.wait();
                    let storage = Storage::open(&path)?;
                    let target: i64 = storage.conn.query_row(
                        "SELECT daily_target_ms FROM plan WHERE id='p'",
                        [],
                        |row| row.get(0),
                    )?;
                    assert_eq!(target, 60_000);
                    assert_eq!(storage.segment_span()?, Some((UtcMs(10), UtcMs(20))));
                    storage.recover_capture(&RulesConfig::default())
                }));
            }
            for worker in workers {
                worker.join().map_err(|_| {
                    StorageError::InvalidData("concurrent upgrade panicked".into())
                })??;
            }
            Ok(())
        })?;
        let storage = Storage::open(&path)?;
        let versions: usize = storage.conn.query_row(
            "SELECT count(*) FROM schema_migrations WHERE version IN ('0002_stage1_ledger','0006_capture_checkpoint')",
            [], |row| row.get(0),
        )?;
        assert_eq!(versions, 2);
        let evidence: String = storage.conn.query_row(
            "SELECT evidence FROM auto_attribution WHERE id = 1",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(evidence, "original evidence");
        // Leave the retired migration unclaimed so an older client can tell
        // that its summary column was never installed.
        let claimed: bool = storage.conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE version = '0005_plan_target_and_ai_summary')",
            [],
            |row| row.get(0),
        )?;
        assert!(!claimed);
        drop(storage);
        fs::remove_dir_all(dir)?;
        Ok(())
    }

    #[test]
    fn migration_insert_query_and_redacted_export() {
        let storage = Storage::open_in_memory().unwrap();
        let ev = RawEvent {
            utc_ms: UtcMs(1_000),
            mono_ms: MonoMs(1_000),
            kind: RawEventKind::ForegroundChanged,
            process_name: Some("code.exe".to_string()),
            title: Some(Redacted::new("secret_file.rs".to_string())),
            metadata_json: None,
            is_blacklisted: false,
        };
        storage.append_raw_event(&ev).unwrap();
        assert_eq!(storage.count_raw_events().unwrap(), 1);

        let seg = Segment {
            start_utc_ms: UtcMs(1_000),
            end_utc_ms: UtcMs(61_000),
            start_mono_ms: MonoMs(1_000),
            end_mono_ms: MonoMs(61_000),
            process_name: Some("code.exe".to_string()),
            title: Some(Redacted::new("secret_file.rs".to_string())),
            category: "开发工具".to_string(),
            rule_id: Some("dev-editors".to_string()),
            is_blacklisted: false,
            is_idle: false,
        };
        storage.insert_segment(&seg).unwrap();

        let queried = storage
            .query_segments_between(UtcMs(0), UtcMs(100_000))
            .unwrap();
        assert_eq!(queried.len(), 1);
        assert_eq!(queried[0].duration_ms(), 60_000);

        let temp_out = std::env::temp_dir().join("dg_test_redacted_export.jsonl");
        let count = storage.export_redacted_jsonl(&temp_out).unwrap();
        assert_eq!(count, 1);
        let exported = fs::read_to_string(&temp_out).unwrap();
        let _ = fs::remove_file(&temp_out);
        assert!(!exported.contains("secret_file.rs"));
        assert!(exported.contains("code.exe"));
    }

    #[test]
    fn replay_preserves_blacklisted_duration_and_excludes_locked_time() {
        let storage = Storage::open_in_memory().unwrap();
        // Day bounds: 2026-11-28 UTC+8
        let date = chrono::NaiveDate::from_ymd_opt(2026, 11, 28).unwrap();
        let offset = 8 * 3600;
        let (day_start, _) = UtcMs::local_day_bounds(date, offset).unwrap();
        let t0 = day_start.as_i64() + 3_600_000;

        let raw_stream = vec![
            RawEvent {
                utc_ms: UtcMs(t0),
                mono_ms: MonoMs(10_000),
                kind: RawEventKind::ForegroundChanged,
                process_name: Some("code.exe".to_string()),
                title: Some(Redacted::new(
                    "block.rs - Timanage - Visual Studio Code".to_string(),
                )),
                metadata_json: None,
                is_blacklisted: false,
            },
            RawEvent {
                utc_ms: UtcMs(t0 + 600_000),
                mono_ms: MonoMs(610_000),
                kind: RawEventKind::ForegroundChanged,
                process_name: Some("keepassxc.exe".to_string()),
                title: None,
                metadata_json: None,
                is_blacklisted: true,
            },
            RawEvent {
                utc_ms: UtcMs(t0 + 720_000),
                mono_ms: MonoMs(730_000),
                kind: RawEventKind::SessionLocked,
                process_name: None,
                title: None,
                metadata_json: None,
                is_blacklisted: false,
            },
            RawEvent {
                utc_ms: UtcMs(t0 + 1_320_000),
                mono_ms: MonoMs(1_330_000),
                kind: RawEventKind::SessionUnlocked,
                process_name: None,
                title: None,
                metadata_json: None,
                is_blacklisted: false,
            },
            RawEvent {
                utc_ms: UtcMs(t0 + 1_320_000),
                mono_ms: MonoMs(1_330_000),
                kind: RawEventKind::ForegroundChanged,
                process_name: Some("chrome.exe".to_string()),
                title: Some(Redacted::new("LeetCode 刷题 - Google Chrome".to_string())),
                metadata_json: Some(Redacted::new(
                    r#"{"url":"https://leetcode.cn/problems/two-sum/"}"#.to_string(),
                )),
                is_blacklisted: false,
            },
            RawEvent {
                utc_ms: UtcMs(t0 + 1_920_000),
                mono_ms: MonoMs(1_930_000),
                kind: RawEventKind::Shutdown,
                process_name: None,
                title: None,
                metadata_json: None,
                is_blacklisted: false,
            },
        ];

        for ev in &raw_stream {
            storage.append_raw_event(ev).unwrap();
        }

        let loaded_events = storage
            .query_raw_events_between(UtcMs::new(t0 - 1), UtcMs::new(t0 + 5_000_000))
            .unwrap();
        let rules =
            RulesConfig::from_toml_str(include_str!("../../../configs/rules.toml")).unwrap();
        let segs = replay_raw_events(&loaded_events, rules);
        let summary = summarize_day(&segs, date, offset).unwrap();
        assert_eq!(summary.total_ms, 1_320_000);
        assert_eq!(summary.blacklisted_ms, 120_000);
    }

    #[test]
    fn open_sets_busy_timeout_and_survives_concurrent_writes() -> Result<(), StorageError> {
        let temp_dir = std::env::temp_dir().join(format!(
            "dg_storage_busy_timeout_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |d| d.as_nanos())
        ));
        let db_path = temp_dir.join("busy_test.db");

        let storage = Storage::open(&db_path)?;
        let busy_ms: i64 = storage
            .conn
            .query_row("PRAGMA busy_timeout", [], |row| row.get(0))?;
        assert_eq!(busy_ms, 5_000);

        // Hold an IMMEDIATE write lock on connection 1 while thread 2 opens and writes via Storage::open.
        storage.conn.execute_batch("BEGIN IMMEDIATE;")?;
        let db_path_clone = db_path.clone();
        let writer = std::thread::spawn(move || -> Result<(), StorageError> {
            let s2 = Storage::open(&db_path_clone)?;
            s2.conn.execute(
                "INSERT INTO segment(start_utc_ms,end_utc_ms,start_mono_ms,end_mono_ms,category)
                 VALUES(1,42001,0,42000,'work')",
                [],
            )?;
            Ok(())
        });

        std::thread::sleep(Duration::from_millis(150));
        storage.conn.execute_batch("COMMIT;")?;

        let writer_res = writer
            .join()
            .map_err(|_| StorageError::InvalidData("concurrent writer thread panicked".into()))?;
        writer_res?;

        assert_eq!(storage.segment_span()?, Some((UtcMs(1), UtcMs(42_001))));

        drop(storage);
        let _ = fs::remove_dir_all(&temp_dir);
        Ok(())
    }

    #[test]
    fn purge_expired_details_preserves_durations_and_overlapping_titles() -> Result<(), StorageError>
    {
        let storage = Storage::open_in_memory()?;
        let cutoff = UtcMs(1_000_000);

        // Expired raw events (< cutoff) and retained raw events (>= cutoff).
        storage.append_raw_event(&RawEvent {
            utc_ms: UtcMs(100_000),
            mono_ms: MonoMs(100_000),
            kind: RawEventKind::ForegroundChanged,
            process_name: Some("code.exe".to_string()),
            title: Some(Redacted::new("old_secret.rs".to_string())),
            metadata_json: None,
            is_blacklisted: false,
        })?;
        storage.append_raw_event(&RawEvent {
            utc_ms: UtcMs(999_999),
            mono_ms: MonoMs(999_999),
            kind: RawEventKind::ForegroundChanged,
            process_name: Some("chrome.exe".to_string()),
            title: Some(Redacted::new("old_tab".to_string())),
            metadata_json: None,
            is_blacklisted: false,
        })?;
        storage.append_raw_event(&RawEvent {
            utc_ms: cutoff,
            mono_ms: MonoMs(1_000_000),
            kind: RawEventKind::ForegroundChanged,
            process_name: Some("code.exe".to_string()),
            title: Some(Redacted::new("retained_at_cutoff.rs".to_string())),
            metadata_json: None,
            is_blacklisted: false,
        })?;

        // Expired segment (completely before cutoff), straddling segment, and retained segment.
        storage.insert_segment(&Segment {
            start_utc_ms: UtcMs(100_000),
            end_utc_ms: UtcMs(500_000),
            start_mono_ms: MonoMs(100_000),
            end_mono_ms: MonoMs(500_000),
            process_name: Some("code.exe".to_string()),
            title: Some(Redacted::new("expired_title.rs".to_string())),
            category: "开发工具".to_string(),
            rule_id: Some("dev-editors".to_string()),
            is_blacklisted: false,
            is_idle: false,
        })?;
        storage.insert_segment(&Segment {
            start_utc_ms: UtcMs(900_000),
            end_utc_ms: UtcMs(1_100_000),
            start_mono_ms: MonoMs(900_000),
            end_mono_ms: MonoMs(1_100_000),
            process_name: Some("code.exe".to_string()),
            title: Some(Redacted::new("straddling_title.rs".to_string())),
            category: "开发工具".to_string(),
            rule_id: Some("dev-editors".to_string()),
            is_blacklisted: false,
            is_idle: false,
        })?;
        storage.insert_segment(&Segment {
            start_utc_ms: UtcMs(1_200_000),
            end_utc_ms: UtcMs(1_500_000),
            start_mono_ms: MonoMs(1_200_000),
            end_mono_ms: MonoMs(1_500_000),
            process_name: Some("chrome.exe".to_string()),
            title: Some(Redacted::new("recent_title".to_string())),
            category: "浏览器".to_string(),
            rule_id: Some("browsers".to_string()),
            is_blacklisted: false,
            is_idle: false,
        })?;

        // retention_days == 0 disables purge.
        assert_eq!(storage.purge_expired_details(0, cutoff)?, 0);
        assert_eq!(storage.count_raw_events()?, 3);

        // Purge with retention_days = 30 removes 2 raw events and redacts 1 expired segment title.
        let affected = storage.purge_expired_details(30, cutoff)?;
        assert_eq!(affected, 3);

        // Repeat purge is idempotent.
        assert_eq!(storage.purge_expired_details(30, cutoff)?, 0);

        let raw_events = storage.query_raw_events_between(UtcMs(0), UtcMs(2_000_000))?;
        assert_eq!(raw_events.len(), 1);
        assert_eq!(raw_events[0].utc_ms, cutoff);

        let segments = storage.query_segments_between(UtcMs(0), UtcMs(2_000_000))?;
        assert_eq!(segments.len(), 3);
        assert_eq!(segments[0].title, None);
        assert_eq!(
            segments[1].title.as_ref().map(|t| t.expose().as_str()),
            Some("straddling_title.rs")
        );
        assert_eq!(
            segments[2].title.as_ref().map(|t| t.expose().as_str()),
            Some("recent_title")
        );

        assert_eq!(segments[0].duration_ms(), 400_000);
        Ok(())
    }
}

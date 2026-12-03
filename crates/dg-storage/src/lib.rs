//! SQLite persistence layer for DriftGuard (Stage 0/1A plain SQLite with WAL).

#![forbid(unsafe_code)]

use dg_core::{
    AttributionSource, MonoMs, Plan, RawEvent, RawEventKind, Redacted, RuleCache, RuleCacheEntry,
    RuleCacheStatus, Segment, UserCorrection, UtcMs,
};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::io::{BufWriter, Write};
use std::path::Path;
use std::time::Duration;
use thiserror::Error;
use tracing::debug;

const SQLITE_BUSY_TIMEOUT: Duration = Duration::from_secs(5);

const MIGRATIONS: &[(&str, &str)] = &[
    (
        "0001_init",
        include_str!("../../../migrations/0001_init.sql"),
    ),
    (
        "0002_stage1_ledger",
        include_str!("../../../migrations/0002_stage1_ledger.sql"),
    ),
    (
        "0003_stage3_outbound_and_budget",
        include_str!("../../../migrations/0003_stage3_outbound_and_budget.sql"),
    ),
    (
        "0004_daily_plan_totals",
        include_str!("../../../migrations/0004_daily_plan_totals.sql"),
    ),
    (
        "0005_plan_target_and_ai_summary",
        include_str!("../../../migrations/0005_plan_target_and_ai_summary.sql"),
    ),
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TodoRow {
    pub id: String,
    pub title: String,
    pub due_date: Option<String>,
    pub plan_id: Option<String>,
    pub completed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutboundLogRow {
    pub id: i64,
    pub utc_ms: UtcMs,
    pub model: String,
    pub mode: String,
    pub tokens: u64,
    pub redacted_payload: String,
    pub result_summary: String,
    pub ok: bool,
}

#[derive(Debug, Clone, Copy)]
pub struct NewOutboundLog<'a> {
    pub utc_ms: UtcMs,
    pub model: &'a str,
    pub mode: &'a str,
    pub tokens: u64,
    pub redacted_payload: &'a str,
    pub result_summary: &'a str,
    pub ok: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DailyPlanTotalRow {
    pub date_iso: String,
    pub plan_id: String,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StoredAutoAttribution {
    pub block_key: String,
    pub plan_id: String,
    pub duration_ms: u64,
    pub status: String,
    pub source: String,
    pub confidence: f32,
    pub evidence: String,
    pub summary: Option<String>,
}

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

    /// Stored segments are immutable; inserts and retention deletes change this pair.
    pub fn history_revision(&self, before: UtcMs) -> Result<(i64, i64), StorageError> {
        Ok(self.conn.query_row(
            "SELECT count(*), coalesce(max(id),0) FROM segment WHERE start_utc_ms < ?1",
            [before.0],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?)
    }

    pub fn correct_blocks(
        &mut self,
        keys: &[String],
        plan: &str,
        at: UtcMs,
    ) -> Result<(), StorageError> {
        let tx = self.conn.transaction()?;
        for key in keys {
            tx.execute(
                "INSERT INTO user_correction (block_key,plan_id,created_utc_ms) VALUES (?1,?2,?3)",
                params![key, plan, at.0],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Permanently delete a recorded block range (`[start_utc_ms, end_utc_ms)`) from `segment`,
    /// `raw_event`, and block-level attribution tables, clipping any straddling segments cleanly.
    pub fn delete_block_range(
        &mut self,
        start_utc_ms: UtcMs,
        end_utc_ms: UtcMs,
        block_key: Option<&str>,
    ) -> Result<usize, StorageError> {
        let del_start = start_utc_ms.as_i64();
        let del_end = end_utc_ms.as_i64();
        if del_end <= del_start {
            return Ok(0);
        }

        let tx = self.conn.transaction()?;
        #[allow(clippy::type_complexity)]
        let overlapping: Vec<(
            i64,
            i64,
            i64,
            i64,
            i64,
            Option<String>,
            Option<String>,
            String,
            Option<String>,
            i32,
            i32,
        )> = {
            let mut stmt = tx.prepare(
                "SELECT id, start_utc_ms, end_utc_ms, start_mono_ms, end_mono_ms,
                        process_name, title, category, rule_id, is_blacklisted, is_idle
                 FROM segment
                 WHERE end_utc_ms > ?1 AND start_utc_ms < ?2",
            )?;
            let rows = stmt.query_map(params![del_start, del_end], |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                    row.get(7)?,
                    row.get(8)?,
                    row.get(9)?,
                    row.get(10)?,
                ))
            })?;
            let mut collected = Vec::new();
            for row in rows {
                collected.push(row?);
            }
            collected
        };

        let mut affected_segments = 0usize;
        for (
            id,
            seg_start,
            seg_end,
            start_mono,
            end_mono,
            process_name,
            title,
            category,
            rule_id,
            is_blacklisted,
            is_idle,
        ) in overlapping
        {
            if seg_start >= del_start && seg_end <= del_end {
                let removed = tx.execute("DELETE FROM segment WHERE id = ?1", params![id])?;
                affected_segments = affected_segments.saturating_add(removed);
            } else if seg_start < del_start && seg_end > del_end {
                let left_mono =
                    interpolate_mono_ms(seg_start, seg_end, start_mono, end_mono, del_start);
                let right_mono =
                    interpolate_mono_ms(seg_start, seg_end, start_mono, end_mono, del_end);
                tx.execute(
                    "UPDATE segment SET end_utc_ms = ?1, end_mono_ms = ?2 WHERE id = ?3",
                    params![del_start, left_mono, id],
                )?;
                tx.execute(
                    "INSERT INTO segment (
                        start_utc_ms, end_utc_ms, start_mono_ms, end_mono_ms,
                        process_name, title, category, rule_id, is_blacklisted, is_idle
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                    params![
                        del_end,
                        seg_end,
                        right_mono,
                        end_mono,
                        process_name,
                        title,
                        category,
                        rule_id,
                        is_blacklisted,
                        is_idle,
                    ],
                )?;
                affected_segments = affected_segments.saturating_add(1);
            } else if seg_start < del_start && seg_end > del_start && seg_end <= del_end {
                let cut_mono =
                    interpolate_mono_ms(seg_start, seg_end, start_mono, end_mono, del_start);
                tx.execute(
                    "UPDATE segment SET end_utc_ms = ?1, end_mono_ms = ?2 WHERE id = ?3",
                    params![del_start, cut_mono, id],
                )?;
                affected_segments = affected_segments.saturating_add(1);
            } else if seg_start >= del_start && seg_start < del_end && seg_end > del_end {
                let cut_mono =
                    interpolate_mono_ms(seg_start, seg_end, start_mono, end_mono, del_end);
                tx.execute(
                    "UPDATE segment SET start_utc_ms = ?1, start_mono_ms = ?2 WHERE id = ?3",
                    params![del_end, cut_mono, id],
                )?;
                affected_segments = affected_segments.saturating_add(1);
            }
        }

        tx.execute(
            "DELETE FROM raw_event WHERE utc_ms >= ?1 AND utc_ms < ?2",
            params![del_start, del_end],
        )?;

        if let Some(key) = block_key.filter(|k| !k.is_empty()) {
            tx.execute(
                "DELETE FROM user_correction WHERE block_key = ?1",
                params![key],
            )?;
            tx.execute(
                "DELETE FROM auto_attribution WHERE block_key = ?1",
                params![key],
            )?;
            tx.execute("DELETE FROM block WHERE block_key = ?1", params![key])?;
        }

        tx.commit()?;
        Ok(affected_segments)
    }

    /// Delete a goal (`plan`) and clean up dangling references while keeping underlying recorded segments intact.
    pub fn delete_plan(&mut self, plan_id: &str) -> Result<bool, StorageError> {
        if plan_id.trim().is_empty() {
            return Ok(false);
        }
        let tx = self.conn.transaction()?;
        let removed = tx.execute("DELETE FROM plan WHERE id = ?1", params![plan_id])?;
        tx.execute(
            "DELETE FROM rule_cache WHERE plan_id = ?1",
            params![plan_id],
        )?;
        tx.execute(
            "DELETE FROM user_correction WHERE plan_id = ?1",
            params![plan_id],
        )?;
        tx.execute(
            "DELETE FROM auto_attribution WHERE plan_id = ?1",
            params![plan_id],
        )?;
        tx.execute(
            "UPDATE todo SET plan_id = NULL WHERE plan_id = ?1",
            params![plan_id],
        )?;
        tx.execute(
            "DELETE FROM daily_plan_totals WHERE plan_id = ?1",
            params![plan_id],
        )?;
        tx.commit()?;
        Ok(removed > 0)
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
        self.conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA busy_timeout = 5000;",
        )?;

        self.conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS schema_migrations (
                version TEXT PRIMARY KEY,
                applied_at_ms INTEGER NOT NULL
            );",
        )?;

        for &(version, sql) in MIGRATIONS {
            let applied: i64 = self.conn.query_row(
                "SELECT COUNT(*) FROM schema_migrations WHERE version = ?1",
                params![version],
                |row| row.get(0),
            )?;

            if applied == 0 {
                self.conn.execute_batch(sql)?;
                self.conn.execute(
                    "INSERT INTO schema_migrations (version, applied_at_ms) VALUES (?1, strftime('%s','now') * 1000)",
                    params![version],
                )?;
                debug!(version, "applied migration");
            }
        }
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
        let title_str = seg.title.as_ref().map(|t| t.expose().as_str());
        self.conn.execute(
            "INSERT INTO segment (
                start_utc_ms, end_utc_ms, start_mono_ms, end_mono_ms,
                process_name, title, category, rule_id, is_blacklisted, is_idle
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                seg.start_utc_ms.as_i64(),
                seg.end_utc_ms.as_i64(),
                i64::try_from(seg.start_mono_ms.as_u64()).unwrap_or(i64::MAX),
                i64::try_from(seg.end_mono_ms.as_u64()).unwrap_or(i64::MAX),
                seg.process_name.as_deref(),
                title_str,
                seg.category.as_str(),
                seg.rule_id.as_deref(),
                i32::from(seg.is_blacklisted),
                i32::from(seg.is_idle),
            ],
        )?;
        Ok(self.conn.last_insert_rowid())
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

        let rows = stmt.query_map(params![range_start.as_i64(), range_end.as_i64()], |row| {
            let start_utc_ms = UtcMs::new(row.get(0)?);
            let end_utc_ms = UtcMs::new(row.get(1)?);
            let start_mono_raw: i64 = row.get(2)?;
            let end_mono_raw: i64 = row.get(3)?;
            let process_name: Option<String> = row.get(4)?;
            let title_raw: Option<String> = row.get(5)?;
            let category: String = row.get(6)?;
            let rule_id: Option<String> = row.get(7)?;
            let is_blacklisted: i32 = row.get(8)?;
            let is_idle: i32 = row.get(9)?;

            Ok(Segment {
                start_utc_ms,
                end_utc_ms,
                start_mono_ms: MonoMs::new(u64::try_from(start_mono_raw).unwrap_or(0)),
                end_mono_ms: MonoMs::new(u64::try_from(end_mono_raw).unwrap_or(0)),
                process_name,
                title: title_raw.map(Redacted::new),
                category,
                rule_id,
                is_blacklisted: is_blacklisted != 0,
                is_idle: is_idle != 0,
            })
        })?;

        let mut out = Vec::new();
        for item in rows {
            out.push(item?);
        }
        Ok(out)
    }

    pub fn upsert_plan(&self, plan: &Plan) -> Result<(), StorageError> {
        let keywords_json = serde_json::to_string(&plan.keywords)?;
        let repos_json = serde_json::to_string(&plan.repos)?;
        let domains_json = serde_json::to_string(&plan.domains)?;
        let daily_target_ms = plan
            .daily_target_ms
            .map(|ms| {
                i64::try_from(ms).map_err(|_| {
                    StorageError::InvalidData(format!("plan daily_target_ms overflow: {ms}"))
                })
            })
            .transpose()?;
        self.conn.execute(
            "INSERT INTO plan (id, name, description, keywords_json, repos_json, domains_json, archived, daily_target_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                description = excluded.description,
                keywords_json = excluded.keywords_json,
                repos_json = excluded.repos_json,
                domains_json = excluded.domains_json,
                archived = excluded.archived,
                daily_target_ms = excluded.daily_target_ms",
            params![
                plan.id,
                plan.name,
                plan.description,
                keywords_json,
                repos_json,
                domains_json,
                i32::from(plan.archived),
                daily_target_ms,
            ],
        )?;
        Ok(())
    }

    pub fn list_plans(&self, include_archived: bool) -> Result<Vec<Plan>, StorageError> {
        let sql = if include_archived {
            "SELECT id, name, description, keywords_json, repos_json, domains_json, archived, daily_target_ms FROM plan ORDER BY name ASC"
        } else {
            "SELECT id, name, description, keywords_json, repos_json, domains_json, archived, daily_target_ms FROM plan WHERE archived = 0 ORDER BY name ASC"
        };
        let mut stmt = self.conn.prepare(sql)?;
        let rows = stmt.query_map([], |row| {
            let id: String = row.get(0)?;
            let name: String = row.get(1)?;
            let description: String = row.get(2)?;
            let keywords_json: String = row.get(3)?;
            let repos_json: String = row.get(4)?;
            let domains_json: String = row.get(5)?;
            let archived: i32 = row.get(6)?;
            let daily_target_ms: Option<i64> = row.get(7)?;
            Ok((
                id,
                name,
                description,
                keywords_json,
                repos_json,
                domains_json,
                archived,
                daily_target_ms,
            ))
        })?;

        let mut out = Vec::new();
        for row in rows {
            let (
                id,
                name,
                description,
                keywords_json,
                repos_json,
                domains_json,
                archived,
                daily_target_ms_raw,
            ) = row?;
            let daily_target_ms = daily_target_ms_raw
                .map(|ms| {
                    u64::try_from(ms).map_err(|_| {
                        StorageError::InvalidData(format!(
                            "negative daily_target_ms '{ms}' in plan"
                        ))
                    })
                })
                .transpose()?;
            out.push(Plan {
                id,
                name,
                description,
                keywords: serde_json::from_str(&keywords_json)?,
                repos: serde_json::from_str(&repos_json)?,
                domains: serde_json::from_str(&domains_json)?,
                archived: archived != 0,
                daily_target_ms,
            });
        }
        Ok(out)
    }

    pub fn upsert_auto_attribution(
        &mut self,
        row: &StoredAutoAttribution,
    ) -> Result<(), StorageError> {
        let duration_ms = i64::try_from(row.duration_ms).map_err(|_| {
            StorageError::InvalidData(format!(
                "auto_attribution duration_ms overflow: {}",
                row.duration_ms
            ))
        })?;
        let tx = self.conn.transaction()?;
        tx.execute(
            "DELETE FROM auto_attribution WHERE block_key = ?1",
            params![row.block_key],
        )?;
        tx.execute(
            "INSERT INTO auto_attribution (
                block_key, plan_id, duration_ms, status, source, confidence, evidence, summary
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                row.block_key,
                row.plan_id,
                duration_ms,
                row.status,
                row.source,
                f64::from(row.confidence),
                row.evidence,
                row.summary.as_deref(),
            ],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn list_auto_attributions(&self) -> Result<Vec<StoredAutoAttribution>, StorageError> {
        let mut stmt = self.conn.prepare(
            "SELECT block_key, plan_id, duration_ms, status, source, confidence, evidence, summary
             FROM auto_attribution
             ORDER BY id ASC",
        )?;
        let rows = stmt.query_map([], |row| {
            let block_key: String = row.get(0)?;
            let plan_id: String = row.get(1)?;
            let duration_raw: i64 = row.get(2)?;
            let status: String = row.get(3)?;
            let source: String = row.get(4)?;
            let confidence_raw: f64 = row.get(5)?;
            let evidence: String = row.get(6)?;
            let summary: Option<String> = row.get(7)?;
            Ok((
                block_key,
                plan_id,
                duration_raw,
                status,
                source,
                confidence_raw,
                evidence,
                summary,
            ))
        })?;
        let mut out = Vec::new();
        for row in rows {
            let (
                block_key,
                plan_id,
                duration_raw,
                status,
                source,
                confidence_raw,
                evidence,
                summary,
            ) = row?;
            let duration_ms = u64::try_from(duration_raw).map_err(|_| {
                StorageError::InvalidData(format!(
                    "negative duration_ms '{duration_raw}' in auto_attribution"
                ))
            })?;
            out.push(StoredAutoAttribution {
                block_key,
                plan_id,
                duration_ms,
                status,
                source,
                confidence: confidence_raw as f32,
                evidence,
                summary,
            });
        }
        Ok(out)
    }

    pub fn upsert_rule_cache(&self, entry: &RuleCacheEntry) -> Result<(), StorageError> {
        self.conn.execute(
            "INSERT INTO rule_cache (feature_key, plan_id, source, hit_count, status, updated_utc_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(feature_key) DO UPDATE SET
                plan_id = excluded.plan_id,
                source = excluded.source,
                hit_count = excluded.hit_count,
                status = excluded.status,
                updated_utc_ms = excluded.updated_utc_ms",
            params![
                entry.feature_key,
                entry.plan_id,
                entry.source.as_str(),
                i64::from(entry.hit_count),
                entry.status.as_str(),
                entry.updated_utc_ms.as_i64(),
            ],
        )?;
        Ok(())
    }

    pub fn load_rule_cache(&self) -> Result<RuleCache, StorageError> {
        let mut stmt = self.conn.prepare(
            "SELECT feature_key, plan_id, source, hit_count, status, updated_utc_ms FROM rule_cache",
        )?;
        let rows = stmt.query_map([], |row| {
            let feature_key: String = row.get(0)?;
            let plan_id: String = row.get(1)?;
            let source_str: String = row.get(2)?;
            let hit_count: i64 = row.get(3)?;
            let status_str: String = row.get(4)?;
            let updated_utc_ms: i64 = row.get(5)?;
            Ok((
                feature_key,
                plan_id,
                source_str,
                hit_count,
                status_str,
                updated_utc_ms,
            ))
        })?;

        let mut entries = Vec::new();
        for row in rows {
            let (feature_key, plan_id, source_str, hit_count, status_str, updated_utc_ms) = row?;
            let source = AttributionSource::from_db_str(&source_str).ok_or_else(|| {
                StorageError::InvalidData(format!("unknown attribution source '{source_str}'"))
            })?;
            let status = RuleCacheStatus::from_db_str(&status_str).ok_or_else(|| {
                StorageError::InvalidData(format!("unknown rule_cache status '{status_str}'"))
            })?;
            entries.push(RuleCacheEntry {
                feature_key,
                plan_id,
                source,
                hit_count: u32::try_from(hit_count).unwrap_or(0),
                status,
                updated_utc_ms: UtcMs::new(updated_utc_ms),
            });
        }
        Ok(RuleCache::from_entries(entries))
    }

    pub fn insert_user_correction(&self, corr: &UserCorrection) -> Result<i64, StorageError> {
        self.conn.execute(
            "INSERT INTO user_correction (block_key, plan_id, created_utc_ms, note)
             VALUES (?1, ?2, ?3, ?4)",
            params![
                corr.block_key,
                corr.plan_id.as_deref(),
                corr.created_utc_ms.as_i64(),
                corr.note.as_deref(),
            ],
        )?;
        Ok(self.conn.last_insert_rowid())
    }

    pub fn list_user_corrections(&self) -> Result<Vec<UserCorrection>, StorageError> {
        let mut stmt = self.conn.prepare(
            "SELECT block_key, plan_id, created_utc_ms, note FROM user_correction ORDER BY id ASC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(UserCorrection {
                block_key: row.get(0)?,
                plan_id: row.get(1)?,
                created_utc_ms: UtcMs::new(row.get(2)?),
                note: row.get(3)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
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

    pub fn kind_roundtrip_check(kind: RawEventKind) -> &'static str {
        kind.as_str()
    }

    pub fn append_outbound_log(&self, entry: &NewOutboundLog<'_>) -> Result<i64, StorageError> {
        self.conn.execute(
            "INSERT INTO outbound_log (utc_ms, model, mode, tokens, redacted_payload, result_summary, ok)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                entry.utc_ms.as_i64(),
                entry.model,
                entry.mode,
                i64::try_from(entry.tokens).unwrap_or(i64::MAX),
                entry.redacted_payload,
                entry.result_summary,
                i32::from(entry.ok),
            ],
        )?;
        Ok(self.conn.last_insert_rowid())
    }

    pub fn query_outbound_logs_between(
        &self,
        range_start: UtcMs,
        range_end: UtcMs,
    ) -> Result<Vec<OutboundLogRow>, StorageError> {
        let mut stmt = self.conn.prepare(
            "SELECT id, utc_ms, model, mode, tokens, redacted_payload, result_summary, ok
             FROM outbound_log
             WHERE utc_ms >= ?1 AND utc_ms < ?2
             ORDER BY id ASC",
        )?;
        let rows = stmt.query_map(params![range_start.as_i64(), range_end.as_i64()], |row| {
            let tokens_raw: i64 = row.get(4)?;
            let ok_raw: i32 = row.get(7)?;
            Ok(OutboundLogRow {
                id: row.get(0)?,
                utc_ms: UtcMs::new(row.get(1)?),
                model: row.get(2)?,
                mode: row.get(3)?,
                tokens: u64::try_from(tokens_raw).unwrap_or(0),
                redacted_payload: row.get(5)?,
                result_summary: row.get(6)?,
                ok: ok_raw != 0,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn add_daily_budget_usage(
        &self,
        date: &str,
        tokens_delta: u64,
        screenshots_delta: u32,
    ) -> Result<(), StorageError> {
        self.conn.execute(
            "INSERT INTO daily_budget (date, tokens_used, screenshots_used)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(date) DO UPDATE SET
                tokens_used = tokens_used + excluded.tokens_used,
                screenshots_used = screenshots_used + excluded.screenshots_used",
            params![
                date,
                i64::try_from(tokens_delta).unwrap_or(i64::MAX),
                i64::from(screenshots_delta),
            ],
        )?;
        Ok(())
    }

    pub fn get_daily_budget_usage(&self, date: &str) -> Result<(u64, u32), StorageError> {
        let mut stmt = self
            .conn
            .prepare("SELECT tokens_used, screenshots_used FROM daily_budget WHERE date = ?1")?;
        let mut rows = stmt.query(params![date])?;
        if let Some(row) = rows.next()? {
            let tokens_raw: i64 = row.get(0)?;
            let shots_raw: i64 = row.get(1)?;
            Ok((
                u64::try_from(tokens_raw).unwrap_or(0),
                u32::try_from(shots_raw).unwrap_or(0),
            ))
        } else {
            Ok((0, 0))
        }
    }

    pub fn upsert_todo(&self, todo: &TodoRow) -> Result<(), StorageError> {
        self.conn.execute(
            "INSERT INTO todo (id, title, due_date, plan_id, completed)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(id) DO UPDATE SET
                title = excluded.title,
                due_date = excluded.due_date,
                plan_id = excluded.plan_id,
                completed = excluded.completed",
            params![
                todo.id,
                todo.title,
                todo.due_date.as_deref(),
                todo.plan_id.as_deref(),
                i32::from(todo.completed),
            ],
        )?;
        Ok(())
    }

    pub fn list_todos(&self) -> Result<Vec<TodoRow>, StorageError> {
        let mut stmt = self.conn.prepare(
            "SELECT id, title, due_date, plan_id, completed FROM todo ORDER BY completed ASC, rowid DESC",
        )?;
        let rows = stmt.query_map([], |row| {
            let done: i32 = row.get(4)?;
            Ok(TodoRow {
                id: row.get(0)?,
                title: row.get(1)?,
                due_date: row.get(2)?,
                plan_id: row.get(3)?,
                completed: done != 0,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn toggle_todo(&self, todo_id: &str) -> Result<(), StorageError> {
        self.conn.execute(
            "UPDATE todo SET completed = CASE WHEN completed = 0 THEN 1 ELSE 0 END WHERE id = ?1",
            params![todo_id],
        )?;
        Ok(())
    }

    pub fn blacklist_rule_cache_key(&self, feature_key: &str) -> Result<(), StorageError> {
        self.conn.execute(
            "UPDATE rule_cache SET status = 'blacklisted' WHERE feature_key = ?1",
            params![feature_key],
        )?;
        Ok(())
    }

    /// Upsert materialized daily plan duration totals (redacted of window titles and raw details).
    pub fn upsert_daily_plan_totals(
        &self,
        entries: &[DailyPlanTotalRow],
    ) -> Result<(), StorageError> {
        if entries.is_empty() {
            return Ok(());
        }
        let tx = self.conn.unchecked_transaction()?;
        {
            let mut stmt = tx.prepare(
                "INSERT INTO daily_plan_totals (date_iso, plan_id, duration_ms)
                 VALUES (?1, ?2, ?3)
                 ON CONFLICT(date_iso, plan_id) DO UPDATE SET
                    duration_ms = excluded.duration_ms",
            )?;
            for entry in entries {
                let duration_ms = i64::try_from(entry.duration_ms).map_err(|_| {
                    StorageError::InvalidData(format!(
                        "daily_plan_totals duration_ms overflow: {}",
                        entry.duration_ms
                    ))
                })?;
                stmt.execute(params![entry.date_iso, entry.plan_id, duration_ms])?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    /// Query materialized daily plan totals for the inclusive ISO date range `[start_date_iso, end_date_iso]`.
    pub fn query_daily_plan_totals_between(
        &self,
        start_date_iso: &str,
        end_date_iso: &str,
    ) -> Result<Vec<DailyPlanTotalRow>, StorageError> {
        let mut stmt = self.conn.prepare(
            "SELECT date_iso, plan_id, duration_ms
             FROM daily_plan_totals
             WHERE date_iso >= ?1 AND date_iso <= ?2
             ORDER BY date_iso ASC, plan_id ASC",
        )?;
        let rows = stmt.query_map(params![start_date_iso, end_date_iso], |row| {
            let date_iso: String = row.get(0)?;
            let plan_id: String = row.get(1)?;
            let duration_raw: i64 = row.get(2)?;
            Ok((date_iso, plan_id, duration_raw))
        })?;
        let mut out = Vec::new();
        for row in rows {
            let (date_iso, plan_id, duration_raw) = row?;
            let duration_ms = u64::try_from(duration_raw).map_err(|_| {
                StorageError::InvalidData(format!(
                    "negative duration_ms '{duration_raw}' in daily_plan_totals"
                ))
            })?;
            out.push(DailyPlanTotalRow {
                date_iso,
                plan_id,
                duration_ms,
            });
        }
        Ok(out)
    }

    /// Purge raw event details older than `cutoff_utc_ms` and redact window titles on expired
    /// segments, while leaving materialized `daily_plan_totals` intact.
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

fn interpolate_mono_ms(
    seg_start: i64,
    seg_end: i64,
    start_mono: i64,
    end_mono: i64,
    cut_utc: i64,
) -> i64 {
    let span_utc = i128::from(seg_end) - i128::from(seg_start);
    if span_utc <= 0 {
        return start_mono;
    }
    let span_mono = i128::from(end_mono) - i128::from(start_mono);
    let offset_utc = (i128::from(cut_utc) - i128::from(seg_start)).clamp(0, span_utc);
    let interpolated = i128::from(start_mono) + (span_mono * offset_utc) / span_utc;
    let lo = start_mono.min(end_mono);
    let hi = start_mono.max(end_mono);
    i64::try_from(interpolated)
        .unwrap_or(start_mono)
        .clamp(lo, hi)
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
    use dg_core::{
        apply_user_corrections, build_blocks_and_attributions, replay_raw_events, summarize_day,
        verify_ledger_invariants, BlockConfig, RulesConfig,
    };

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
    fn stage1_plan_rule_cache_correction_and_end_to_end_replay() {
        let storage = Storage::open_in_memory().unwrap();
        storage
            .upsert_plan(&Plan {
                id: "prod".to_string(),
                name: "个人产品".to_string(),
                description: "DriftGuard desktop ledger".to_string(),
                keywords: vec!["driftguard".to_string()],
                repos: vec!["Timanage".to_string()],
                domains: vec![],
                archived: false,
                daily_target_ms: None,
            })
            .unwrap();
        storage
            .upsert_plan(&Plan {
                id: "interview".to_string(),
                name: "面试准备".to_string(),
                description: "算法刷题".to_string(),
                keywords: vec!["leetcode".to_string()],
                repos: vec![],
                domains: vec!["leetcode.cn".to_string()],
                archived: false,
                daily_target_ms: None,
            })
            .unwrap();

        let mut cache = RuleCache::new();
        let entry = cache
            .record_observation(
                "domain_path:docs.rs/rusqlite",
                "prod",
                0.95,
                dg_core::AttributionSource::UserCorrection,
                UtcMs(500),
            )
            .unwrap()
            .clone();
        storage.upsert_rule_cache(&entry).unwrap();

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
        let plans = storage.list_plans(false).unwrap();
        let loaded_cache = storage.load_rule_cache().unwrap();
        let rules =
            RulesConfig::from_toml_str(include_str!("../../../configs/rules.toml")).unwrap();

        let segs = replay_raw_events(&loaded_events, rules.clone());
        let blocks = build_blocks_and_attributions(
            &segs,
            &plans,
            &[],
            &loaded_cache,
            &rules,
            &BlockConfig::default(),
        );
        assert_eq!(blocks.len(), 3);
        assert!(verify_ledger_invariants(&segs, &blocks).is_ok());

        let corr = UserCorrection {
            block_key: blocks[2].block_key.clone(),
            plan_id: Some("prod".to_string()),
            created_utc_ms: UtcMs(t0 + 2_000_000),
            note: Some("researched algorithm for product".to_string()),
        };
        storage.insert_user_correction(&corr).unwrap();
        let corrs = storage.list_user_corrections().unwrap();
        let final_blocks = apply_user_corrections(&blocks, &corrs);
        assert_eq!(final_blocks[2].attributions[0].plan_id, "prod");
        assert!(verify_ledger_invariants(&segs, &final_blocks).is_ok());

        let summary = summarize_day(&segs, date, offset).unwrap();
        assert_eq!(summary.total_ms, 1_320_000);
        assert_eq!(summary.blacklisted_ms, 120_000);
    }

    #[test]
    fn stage3_outbound_log_and_daily_budget_roundtrip() {
        let storage = Storage::open_in_memory().unwrap();
        storage
            .append_outbound_log(&NewOutboundLog {
                utc_ms: UtcMs(5_000),
                model: "deepseek-chat",
                mode: "text",
                tokens: 1250,
                redacted_payload: "sanitized summary",
                result_summary: "prod (0.90)",
                ok: true,
            })
            .unwrap();
        let logs = storage
            .query_outbound_logs_between(UtcMs(0), UtcMs(10_000))
            .unwrap();
        assert_eq!(logs.len(), 1);
        assert_eq!(logs[0].tokens, 1250);
        assert!(logs[0].ok);

        storage
            .add_daily_budget_usage("2026-11-28", 1250, 0)
            .unwrap();
        storage
            .add_daily_budget_usage("2026-11-28", 500, 1)
            .unwrap();
        let (toks, shots) = storage.get_daily_budget_usage("2026-11-28").unwrap();
        assert_eq!(toks, 1750);
        assert_eq!(shots, 1);
    }

    #[test]
    fn daily_plan_totals_upsert_and_query_between() -> Result<(), StorageError> {
        let storage = Storage::open_in_memory()?;

        storage.upsert_daily_plan_totals(&[])?;
        assert!(storage
            .query_daily_plan_totals_between("2026-11-01", "2026-11-30")?
            .is_empty());

        storage.upsert_daily_plan_totals(&[
            DailyPlanTotalRow {
                date_iso: "2026-11-28".to_string(),
                plan_id: "prod".to_string(),
                duration_ms: 1_200_000,
            },
            DailyPlanTotalRow {
                date_iso: "2026-11-27".to_string(),
                plan_id: "study".to_string(),
                duration_ms: 900_000,
            },
            DailyPlanTotalRow {
                date_iso: "2026-11-28".to_string(),
                plan_id: "alpha".to_string(),
                duration_ms: 300_000,
            },
            DailyPlanTotalRow {
                date_iso: "2026-12-01".to_string(),
                plan_id: "prod".to_string(),
                duration_ms: 600_000,
            },
        ])?;

        // Overwrite an existing (date_iso, plan_id) entry while leaving others intact.
        storage.upsert_daily_plan_totals(&[DailyPlanTotalRow {
            date_iso: "2026-11-28".to_string(),
            plan_id: "prod".to_string(),
            duration_ms: 1_500_000,
        }])?;

        let rows = storage.query_daily_plan_totals_between("2026-11-27", "2026-11-28")?;
        assert_eq!(
            rows,
            vec![
                DailyPlanTotalRow {
                    date_iso: "2026-11-27".to_string(),
                    plan_id: "study".to_string(),
                    duration_ms: 900_000,
                },
                DailyPlanTotalRow {
                    date_iso: "2026-11-28".to_string(),
                    plan_id: "alpha".to_string(),
                    duration_ms: 300_000,
                },
                DailyPlanTotalRow {
                    date_iso: "2026-11-28".to_string(),
                    plan_id: "prod".to_string(),
                    duration_ms: 1_500_000,
                },
            ]
        );

        let dec_rows = storage.query_daily_plan_totals_between("2026-12-01", "2026-12-01")?;
        assert_eq!(
            dec_rows,
            vec![DailyPlanTotalRow {
                date_iso: "2026-12-01".to_string(),
                plan_id: "prod".to_string(),
                duration_ms: 600_000,
            }]
        );

        let overflow = storage.upsert_daily_plan_totals(&[DailyPlanTotalRow {
            date_iso: "2026-12-01".to_string(),
            plan_id: "prod".to_string(),
            duration_ms: u64::MAX,
        }]);
        assert!(matches!(overflow, Err(StorageError::InvalidData(_))));

        Ok(())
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
            s2.upsert_daily_plan_totals(&[DailyPlanTotalRow {
                date_iso: "2026-12-01".to_string(),
                plan_id: "prod".to_string(),
                duration_ms: 42_000,
            }])?;
            Ok(())
        });

        std::thread::sleep(Duration::from_millis(150));
        storage.conn.execute_batch("COMMIT;")?;

        let writer_res = writer
            .join()
            .map_err(|_| StorageError::InvalidData("concurrent writer thread panicked".into()))?;
        writer_res?;

        let rows = storage.query_daily_plan_totals_between("2026-12-01", "2026-12-01")?;
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].duration_ms, 42_000);

        drop(storage);
        let _ = fs::remove_dir_all(&temp_dir);
        Ok(())
    }

    #[test]
    fn purge_expired_details_preserves_daily_plan_totals() -> Result<(), StorageError> {
        let storage = Storage::open_in_memory()?;
        let cutoff = UtcMs(1_000_000);

        // Materialize daily plan totals before purging historical details.
        storage.upsert_daily_plan_totals(&[
            DailyPlanTotalRow {
                date_iso: "2026-10-15".to_string(),
                plan_id: "prod".to_string(),
                duration_ms: 3_600_000,
            },
            DailyPlanTotalRow {
                date_iso: "2026-11-30".to_string(),
                plan_id: "prod".to_string(),
                duration_ms: 1_800_000,
            },
        ])?;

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

        // Materialized daily_plan_totals remain completely intact after detail purge.
        let totals = storage.query_daily_plan_totals_between("2026-10-01", "2026-12-31")?;
        assert_eq!(
            totals,
            vec![
                DailyPlanTotalRow {
                    date_iso: "2026-10-15".to_string(),
                    plan_id: "prod".to_string(),
                    duration_ms: 3_600_000,
                },
                DailyPlanTotalRow {
                    date_iso: "2026-11-30".to_string(),
                    plan_id: "prod".to_string(),
                    duration_ms: 1_800_000,
                },
            ]
        );

        Ok(())
    }

    #[test]
    fn migrates_existing_v3_database_preserving_data() -> Result<(), StorageError> {
        let temp_dir = std::env::temp_dir().join(format!(
            "dg_storage_v3_upgrade_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |d| d.as_nanos())
        ));
        fs::create_dir_all(&temp_dir)?;
        let db_path = temp_dir.join("legacy_v3.db");

        {
            let conn = Connection::open(&db_path)?;
            conn.execute_batch(
                "CREATE TABLE IF NOT EXISTS schema_migrations (
                    version TEXT PRIMARY KEY,
                    applied_at_ms INTEGER NOT NULL
                );",
            )?;
            for &(version, sql) in &MIGRATIONS[..3] {
                conn.execute_batch(sql)?;
                conn.execute(
                    "INSERT INTO schema_migrations (version, applied_at_ms) VALUES (?1, 1000)",
                    params![version],
                )?;
            }
            conn.execute(
                "INSERT INTO segment (
                    start_utc_ms, end_utc_ms, start_mono_ms, end_mono_ms,
                    process_name, title, category, rule_id, is_blacklisted, is_idle
                 ) VALUES (1000, 61000, 1000, 61000, 'code.exe', 'main.rs', '开发工具', NULL, 0, 0)",
                [],
            )?;
        }

        let storage = Storage::open(&db_path)?;
        let applied_count: i64 = storage.conn.query_row(
            "SELECT COUNT(*) FROM schema_migrations WHERE version = '0004_daily_plan_totals'",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(applied_count, 1);

        let segments = storage.query_segments_between(UtcMs(0), UtcMs(100_000))?;
        assert_eq!(segments.len(), 1);

        storage.upsert_daily_plan_totals(&[DailyPlanTotalRow {
            date_iso: "2026-11-30".to_string(),
            plan_id: "prod".to_string(),
            duration_ms: 60_000,
        }])?;
        assert_eq!(
            storage
                .query_daily_plan_totals_between("2026-11-30", "2026-11-30")?
                .len(),
            1
        );

        drop(storage);
        let _ = fs::remove_dir_all(&temp_dir);
        Ok(())
    }

    #[test]
    fn delete_block_range_removes_target_and_clips_straddling_segments() -> Result<(), StorageError>
    {
        let mut storage = Storage::open_in_memory()?;

        // 1. Straddling segment [10_000, 30_000) -> clipped at del_start = 20_000.
        storage.insert_segment(&Segment {
            start_utc_ms: UtcMs(10_000),
            end_utc_ms: UtcMs(30_000),
            start_mono_ms: MonoMs(1_000),
            end_mono_ms: MonoMs(21_000),
            process_name: Some("code.exe".to_string()),
            title: Some(Redacted::new("left_half".to_string())),
            category: "开发工具".to_string(),
            rule_id: None,
            is_blacklisted: false,
            is_idle: false,
        })?;
        // 2. Contained target segment [30_000, 60_000) -> removed completely.
        storage.insert_segment(&Segment {
            start_utc_ms: UtcMs(30_000),
            end_utc_ms: UtcMs(60_000),
            start_mono_ms: MonoMs(21_000),
            end_mono_ms: MonoMs(51_000),
            process_name: Some("chrome.exe".to_string()),
            title: Some(Redacted::new("deleted_block".to_string())),
            category: "浏览器".to_string(),
            rule_id: None,
            is_blacklisted: false,
            is_idle: false,
        })?;
        // 3. Neighboring untouched segment [80_000, 120_000).
        storage.insert_segment(&Segment {
            start_utc_ms: UtcMs(80_000),
            end_utc_ms: UtcMs(120_000),
            start_mono_ms: MonoMs(71_000),
            end_mono_ms: MonoMs(111_000),
            process_name: Some("code.exe".to_string()),
            title: Some(Redacted::new("untouched".to_string())),
            category: "开发工具".to_string(),
            rule_id: None,
            is_blacklisted: false,
            is_idle: false,
        })?;

        for (ts, title) in [(15_000, "ev_left"), (35_000, "ev_del"), (90_000, "ev_keep")] {
            storage.append_raw_event(&RawEvent {
                utc_ms: UtcMs(ts),
                mono_ms: MonoMs(u64::try_from(ts).unwrap_or(0)),
                kind: RawEventKind::ForegroundChanged,
                process_name: Some("code.exe".to_string()),
                title: Some(Redacted::new(title.to_string())),
                metadata_json: None,
                is_blacklisted: false,
            })?;
        }
        storage.insert_user_correction(&UserCorrection {
            block_key: "blk_del".to_string(),
            plan_id: Some("prod".to_string()),
            created_utc_ms: UtcMs(65_000),
            note: None,
        })?;

        let affected = storage.delete_block_range(UtcMs(20_000), UtcMs(60_000), Some("blk_del"))?;
        assert_eq!(affected, 2);

        let segs = storage.query_segments_between(UtcMs(0), UtcMs(200_000))?;
        assert_eq!(segs.len(), 2);
        assert_eq!(
            (segs[0].start_utc_ms.0, segs[0].end_utc_ms.0),
            (10_000, 20_000)
        );
        assert_eq!(segs[0].end_mono_ms.0, 11_000);
        assert_eq!(
            (segs[1].start_utc_ms.0, segs[1].end_utc_ms.0),
            (80_000, 120_000)
        );

        let raw = storage.query_raw_events_between(UtcMs(0), UtcMs(200_000))?;
        assert_eq!(raw.len(), 2);
        assert_eq!(raw[0].utc_ms.0, 15_000);
        assert_eq!(raw[1].utc_ms.0, 90_000);

        assert!(storage.list_user_corrections()?.is_empty());
        Ok(())
    }

    #[test]
    fn delete_plan_removes_plan_and_cleans_references() -> Result<(), StorageError> {
        let mut storage = Storage::open_in_memory()?;
        storage.upsert_plan(&Plan {
            id: "plan_a".to_string(),
            name: "目标A".to_string(),
            description: String::new(),
            keywords: vec![],
            repos: vec![],
            domains: vec![],
            archived: false,
            daily_target_ms: None,
        })?;
        storage.upsert_plan(&Plan {
            id: "plan_b".to_string(),
            name: "目标B".to_string(),
            description: String::new(),
            keywords: vec![],
            repos: vec![],
            domains: vec![],
            archived: false,
            daily_target_ms: None,
        })?;
        storage.upsert_rule_cache(&RuleCacheEntry {
            feature_key: "repo:a".to_string(),
            plan_id: "plan_a".to_string(),
            source: AttributionSource::UserCorrection,
            hit_count: 2,
            status: RuleCacheStatus::Active,
            updated_utc_ms: UtcMs(10_000),
        })?;
        storage.insert_user_correction(&UserCorrection {
            block_key: "k1".to_string(),
            plan_id: Some("plan_a".to_string()),
            created_utc_ms: UtcMs(10_000),
            note: None,
        })?;
        storage.upsert_todo(&TodoRow {
            id: "t1".to_string(),
            title: "Task".to_string(),
            due_date: Some("2026-12-03".to_string()),
            plan_id: Some("plan_a".to_string()),
            completed: false,
        })?;
        storage.insert_segment(&Segment {
            start_utc_ms: UtcMs(10_000),
            end_utc_ms: UtcMs(70_000),
            start_mono_ms: MonoMs(10_000),
            end_mono_ms: MonoMs(70_000),
            process_name: Some("code.exe".to_string()),
            title: Some(Redacted::new("work".to_string())),
            category: "开发工具".to_string(),
            rule_id: None,
            is_blacklisted: false,
            is_idle: false,
        })?;

        assert!(storage.delete_plan("plan_a")?);
        assert!(!storage.delete_plan("plan_a")?);

        let plans = storage.list_plans(true)?;
        assert_eq!(plans.len(), 1);
        assert_eq!(plans[0].id, "plan_b");
        assert_eq!(storage.load_rule_cache()?.entries().count(), 0);
        assert!(storage.list_user_corrections()?.is_empty());
        let todos = storage.list_todos()?;
        assert_eq!(todos[0].plan_id, None);
        assert_eq!(
            storage
                .query_segments_between(UtcMs(0), UtcMs(100_000))?
                .len(),
            1
        );
        Ok(())
    }

    #[test]
    fn migrates_existing_v4_database_preserving_data() -> Result<(), StorageError> {
        let temp_dir = std::env::temp_dir().join(format!(
            "dg_storage_v4_upgrade_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |d| d.as_nanos())
        ));
        fs::create_dir_all(&temp_dir)?;
        let db_path = temp_dir.join("legacy_v4.db");

        {
            let conn = Connection::open(&db_path)?;
            conn.execute_batch(
                "CREATE TABLE IF NOT EXISTS schema_migrations (
                    version TEXT PRIMARY KEY,
                    applied_at_ms INTEGER NOT NULL
                );",
            )?;
            for &(version, sql) in &MIGRATIONS[..4] {
                conn.execute_batch(sql)?;
                conn.execute(
                    "INSERT INTO schema_migrations (version, applied_at_ms) VALUES (?1, 1000)",
                    params![version],
                )?;
            }
            conn.execute(
                "INSERT INTO plan (id, name, description, keywords_json, repos_json, domains_json, archived)
                 VALUES ('prod', '个人产品', 'DriftGuard', '[]', '[]', '[]', 0)",
                [],
            )?;
            conn.execute(
                "INSERT INTO auto_attribution (block_key, plan_id, duration_ms, status, source, confidence, evidence)
                 VALUES ('blk_legacy', 'prod', 300000, 'final', 'rule', 0.95, 'workspace:Timanage')",
                [],
            )?;
        }

        let mut storage = Storage::open(&db_path)?;
        let applied_count: i64 = storage.conn.query_row(
            "SELECT COUNT(*) FROM schema_migrations WHERE version = '0005_plan_target_and_ai_summary'",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(applied_count, 1);

        let plans = storage.list_plans(true)?;
        assert_eq!(plans.len(), 1);
        assert_eq!(plans[0].id, "prod");
        assert_eq!(plans[0].daily_target_ms, None);

        let attrs = storage.list_auto_attributions()?;
        assert_eq!(attrs.len(), 1);
        assert_eq!(attrs[0].block_key, "blk_legacy");
        assert_eq!(attrs[0].summary, None);

        storage.upsert_auto_attribution(&StoredAutoAttribution {
            block_key: "blk_legacy".to_string(),
            plan_id: "prod".to_string(),
            duration_ms: 300_000,
            status: "final".to_string(),
            source: "text_llm".to_string(),
            confidence: 0.92,
            evidence: "llm".to_string(),
            summary: Some("完成 0005 迁移测试".to_string()),
        })?;
        let updated_attrs = storage.list_auto_attributions()?;
        assert_eq!(updated_attrs.len(), 1);
        assert_eq!(
            updated_attrs[0].summary.as_deref(),
            Some("完成 0005 迁移测试")
        );

        drop(storage);
        let _ = fs::remove_dir_all(&temp_dir);
        Ok(())
    }

    #[test]
    fn plan_daily_target_ms_roundtrip() -> Result<(), StorageError> {
        let storage = Storage::open_in_memory()?;
        let mut plan = Plan {
            id: "prod".to_string(),
            name: "个人产品".to_string(),
            description: "DriftGuard".to_string(),
            keywords: vec!["rust".to_string()],
            repos: vec!["Timanage".to_string()],
            domains: vec![],
            archived: false,
            daily_target_ms: Some(7_200_000),
        };
        storage.upsert_plan(&plan)?;
        let plans = storage.list_plans(false)?;
        assert_eq!(plans.len(), 1);
        assert_eq!(plans[0].daily_target_ms, Some(7_200_000));

        plan.daily_target_ms = None;
        storage.upsert_plan(&plan)?;
        let plans = storage.list_plans(false)?;
        assert_eq!(plans[0].daily_target_ms, None);

        plan.daily_target_ms = Some(u64::MAX);
        assert!(matches!(
            storage.upsert_plan(&plan),
            Err(StorageError::InvalidData(_))
        ));
        Ok(())
    }

    #[test]
    fn auto_attribution_upsert_replaces_existing_and_lists_summary() -> Result<(), StorageError> {
        let mut storage = Storage::open_in_memory()?;
        storage.upsert_auto_attribution(&StoredAutoAttribution {
            block_key: "blk_1".to_string(),
            plan_id: "prod".to_string(),
            duration_ms: 600_000,
            status: "tentative".to_string(),
            source: "text_llm".to_string(),
            confidence: 0.86,
            evidence: "code.exe".to_string(),
            summary: Some("编写存储层持久化逻辑".to_string()),
        })?;
        storage.upsert_auto_attribution(&StoredAutoAttribution {
            block_key: "blk_2".to_string(),
            plan_id: "interview".to_string(),
            duration_ms: 900_000,
            status: "final".to_string(),
            source: "rule".to_string(),
            confidence: 0.99,
            evidence: "leetcode.cn".to_string(),
            summary: None,
        })?;

        // Replace blk_1 with a new row and verify no duplicate remains.
        storage.upsert_auto_attribution(&StoredAutoAttribution {
            block_key: "blk_1".to_string(),
            plan_id: "prod".to_string(),
            duration_ms: 660_000,
            status: "final".to_string(),
            source: "text_llm".to_string(),
            confidence: 0.94,
            evidence: "code.exe + docs.rs".to_string(),
            summary: Some("完善 auto_attribution 读写接口与单测".to_string()),
        })?;

        let rows = storage.list_auto_attributions()?;
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].block_key, "blk_2");
        assert_eq!(rows[0].summary, None);
        assert_eq!(rows[1].block_key, "blk_1");
        assert_eq!(rows[1].duration_ms, 660_000);
        assert_eq!(rows[1].status, "final");
        assert!((rows[1].confidence - 0.94).abs() < 1e-4);
        assert_eq!(
            rows[1].summary.as_deref(),
            Some("完善 auto_attribution 读写接口与单测")
        );
        Ok(())
    }
}

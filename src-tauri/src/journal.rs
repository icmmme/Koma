use crate::{collector::CollectorStatus, time::midnight, DesktopState, PrivacySettingsDto};
use chrono::{Local, NaiveDate, TimeZone};
use serde::Serialize;
use tauri::State;

#[derive(Serialize)]
pub(crate) struct JournalDay {
    pub date: String,
    pub first_date: String,
    pub last_date: String,
    pub segments: Vec<Activity>,
    pub current: Option<Activity>,
}

#[derive(Serialize)]
pub(crate) struct JournalStatus {
    collector: CollectorStatus,
    settings: PrivacySettingsDto,
}

fn status(state: &DesktopState) -> JournalStatus {
    JournalStatus {
        collector: state.collector.status(),
        settings: state.current_settings(),
    }
}

#[tauri::command]
pub(crate) fn get_journal_status(state: State<'_, DesktopState>) -> JournalStatus {
    status(&state)
}

#[derive(Serialize)]
pub(crate) struct Activity {
    pub start_utc_ms: i64,
    pub end_utc_ms: i64,
    pub app_name: String,
    pub title: String,
    pub is_idle: bool,
    pub is_blacklisted: bool,
}

impl Activity {
    fn new(
        start: i64,
        end: i64,
        app: Option<String>,
        title: Option<&str>,
        idle: bool,
        private: bool,
    ) -> Self {
        Self {
            start_utc_ms: start,
            end_utc_ms: end,
            app_name: if private {
                "私密活动".into()
            } else if idle {
                "空闲".into()
            } else {
                app.filter(|a| !a.trim().is_empty())
                    .unwrap_or_else(|| "桌面活动".into())
            },
            title: if private || idle {
                String::new()
            } else {
                title.unwrap_or_default().to_owned()
            },
            is_idle: idle,
            is_blacklisted: private,
        }
    }
}

fn local_date(ms: i64) -> Result<String, String> {
    Local
        .timestamp_millis_opt(ms)
        .single()
        .map(|t| t.date_naive().to_string())
        .ok_or_else(|| "记录日期超出范围".into())
}

// Use half-open wall-clock intervals, matching the Collector's storage ranges.
pub(crate) fn day(state: &DesktopState, date: NaiveDate) -> Result<JournalDay, String> {
    let start = midnight(date)?;
    let end = midnight(date.succ_opt().ok_or("date overflow")?)?;
    let running = state.collector.is_running();
    let live = state.live_state.borrow().clone();
    let (raw, span) = {
        let db = state.lock_storage()?;
        let raw = db
            .query_segments_between(start, end)
            .map_err(|e| e.to_string())?;
        let span = db.segment_span().map_err(|e| e.to_string())?;
        (raw, span)
    };
    let mut segments = Vec::with_capacity(raw.len() + 1);
    for s in raw {
        let lo = s.start_utc_ms.0.max(start.0);
        let hi = s.end_utc_ms.0.min(end.0);
        if hi > lo {
            segments.push(Activity::new(
                lo,
                hi,
                s.process_name,
                s.title.as_ref().map(|t| t.expose().as_str()),
                s.is_idle,
                s.is_blacklisted,
            ));
        }
    }
    let mut first = span.map(|(lo, _)| lo.0);
    let mut last = span.map(|(_, hi)| hi.0);
    let mut current = None;
    if let Some(live) = live {
        let start_ms = live.start_utc_ms.0;
        let stop_ms = live.last_heartbeat_utc_ms.0;
        let private = live.is_blacklisted || state.blacklist.borrow().force_all;
        if stop_ms > start_ms {
            first = Some(first.map_or(start_ms, |v| v.min(start_ms)));
            last = Some(last.map_or(stop_ms, |v| v.max(stop_ms)));
        }
        // The writer may have committed the open interval between the watch read and SQL.
        let lo = start_ms
            .max(start.0)
            .max(segments.last().map_or(start.0, |s| s.end_utc_ms));
        let hi = stop_ms.min(end.0);
        if hi > lo {
            segments.push(Activity::new(
                lo,
                hi,
                live.process_name.clone(),
                live.title.as_deref(),
                live.is_idle,
                private,
            ));
        }
        if running {
            current = Some(Activity::new(
                start_ms,
                stop_ms,
                live.process_name,
                live.title.as_deref(),
                live.is_idle,
                private,
            ));
        }
    }
    Ok(JournalDay {
        date: date.to_string(),
        first_date: first.map(local_date).transpose()?.unwrap_or_default(),
        last_date: last
            .map(|hi| local_date(hi.saturating_sub(1)))
            .transpose()?
            .unwrap_or_default(),
        segments,
        current,
    })
}

#[tauri::command]
pub(crate) fn get_journal_day(
    state: State<'_, DesktopState>,
    date: Option<String>,
) -> Result<JournalDay, String> {
    let date = match date.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        None => Local::now().date_naive(),
        Some(raw) => NaiveDate::parse_from_str(raw, "%Y-%m-%d")
            .map_err(|e| format!("invalid date '{raw}' (expected YYYY-MM-DD): {e}"))?,
    };
    day(&state, date)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        load_settings_file, update_privacy_settings, LiveActivityState, PrivacySettingsPatch,
    };
    use dg_core::UtcMs;
    use dg_storage::Storage;
    use std::{fs, sync::Mutex, time::Duration};
    use tokio::sync::watch;

    #[test]
    fn journal_masks_live_interval_across_settings_save_and_stale_timer(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let dir = std::env::temp_dir().join(format!(
            "koma-journal-{}",
            getrandom::u64().map_err(|e| e.to_string())?
        ));
        fs::create_dir(&dir)?;
        let settings_path = dir.join("settings.json");
        fs::write(
            &settings_path,
            r#"{"blacklist_processes":["vault.exe"],"blacklist_keywords":[],"retention_days":7,"text_model_name":"legacy","outbound_level":"local_only"}"#,
        )?;
        let settings = load_settings_file(&settings_path);
        let date = NaiveDate::from_ymd_opt(2026, 1, 14).ok_or("invalid date")?;
        let start = midnight(date)?.0;
        let live = LiveActivityState {
            process_name: Some("editor.exe".into()),
            title: Some("secret".into()),
            start_utc_ms: UtcMs(start - 1000),
            last_heartbeat_utc_ms: UtcMs(start + 1000),
            category: "work".into(),
            is_idle: false,
            is_blacklisted: false,
        };
        let state = DesktopState {
            collector: Default::default(),
            blacklist: watch::channel(settings.blacklist()).0,
            live_state: watch::channel(Some(live)).1,
            storage: Mutex::new(Storage::open_in_memory()?),
            db_path: dir.join("test.db"),
            settings_path,
            settings: Mutex::new(settings),
            rules: Default::default(),
            darkroom_deadline: Mutex::default(),
        };
        let deadline = state.toggle_darkroom().ok_or("timer did not start")?;
        update_privacy_settings(
            &state,
            PrivacySettingsPatch {
                blacklist_keywords: Some(vec!["bank".into()]),
                ..Default::default()
            },
        )?;
        state.expire_darkroom(deadline - Duration::from_secs(1));
        let journal = day(&state, date)?;
        let segment = &journal.segments[0];
        assert_eq!(
            (segment.start_utc_ms, segment.end_utc_ms),
            (start, start + 1000)
        );
        assert!(segment.is_blacklisted && segment.title.is_empty());
        assert_eq!(segment.app_name, "私密活动");
        assert_eq!(journal.first_date, "2026-01-13");
        assert_eq!(journal.last_date, "2026-01-14");
        assert!(journal.current.is_none());
        let payload = serde_json::to_value(journal)?;
        assert!(payload.get("settings").is_none() && payload.get("collector").is_none());
        let snapshot = status(&state);
        assert_eq!(snapshot.settings.retention_days, 7);
        assert_eq!(snapshot.settings.blacklist_keywords, ["bank"]);
        assert_eq!(snapshot.collector.status, "stopped");
        let saved: serde_json::Value = serde_json::from_slice(&fs::read(&state.settings_path)?)?;
        assert!(saved.get("text_model_name").is_none() && saved.get("outbound_level").is_none());
        state.expire_darkroom(deadline);
        let rules = state.blacklist.borrow();
        assert!(!rules.force_all);
        assert_eq!(rules.processes, ["vault.exe"]);
        assert_eq!(rules.title_keywords, ["bank"]);
        fs::remove_dir_all(dir)?;
        Ok(())
    }
}

use super::*;
use dg_core::{MonoMs, Redacted, Segment, SideEffect, UtcMs};
use std::sync::atomic::AtomicUsize;

const MIN: u64 = 60_000;
struct Fixture {
    state: DesktopState,
    live_tx: tokio::sync::watch::Sender<Option<LiveActivityState>>,
    dir: PathBuf,
    date: NaiveDate,
}
impl Fixture {
    fn new() -> Self {
        static SEQ: AtomicUsize = AtomicUsize::new(0);
        let dir = std::env::temp_dir().join(format!(
            "dg-test-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir(&dir).unwrap();
        let settings = PrivacySettingsDto::default();
        let (blacklist, _) = tokio::sync::watch::channel(settings.blacklist());
        let (live_tx, live_state) = tokio::sync::watch::channel::<Option<LiveActivityState>>(None);
        let db_path = dir.join("test.db");
        let storage = Storage::open(&db_path).unwrap();
        let state = DesktopState {
            db_path,
            storage: Mutex::new(storage),
            settings_path: dir.join("settings.json"),
            pos_path: dir.join("position.json"),
            rules: RulesConfig::from_toml_str(DEFAULT_RULES_TOML).unwrap(),
            settings: Mutex::new(settings),
            blacklist,
            live_state,
            history: Mutex::default(),
            darkroom_until_utc_ms: Arc::new(AtomicI64::new(0)),
            user_wants_visible: Arc::new(AtomicBool::new(false)),
            hidden_by_fullscreen: Arc::new(AtomicBool::new(false)),
            dock_mode: Mutex::new(String::new()),
        };
        Self {
            state,
            live_tx,
            dir,
            date: NaiveDate::from_ymd_opt(2026, 11, 30).unwrap(),
        }
    }
    fn segment(&self, lo: i64, hi: i64, title: &str, idle: bool) -> String {
        let midnight = ledger_days::midnight(self.date).unwrap().0;
        let utc = |m| UtcMs(midnight + m * MIN as i64);
        let mono = |m: i64| MonoMs((3000 + m) as u64 * MIN);
        let seg = Segment {
            start_utc_ms: utc(lo),
            end_utc_ms: utc(hi),
            start_mono_ms: mono(lo),
            end_mono_ms: mono(hi),
            process_name: Some("fixture.exe".into()),
            title: Some(Redacted::new(title.into())),
            category: "未识别".into(),
            rule_id: None,
            is_idle: idle,
            is_blacklisted: false,
        };
        self.state
            .lock_storage()
            .unwrap()
            .insert_segment(&seg)
            .unwrap();
        format!("{}:{}", seg.start_utc_ms.0, seg.start_mono_ms.0)
    }
    fn snapshot(&self) -> AppSnapshotDto {
        snapshot_for_date(&self.state, self.date).unwrap()
    }
    fn plan(&self, id: &str) {
        self.state
            .lock_storage()
            .unwrap()
            .upsert_plan(&Plan {
                id: id.into(),
                name: id.into(),
                description: String::new(),
                keywords: vec![],
                repos: vec![],
                domains: vec![],
                archived: false,
                daily_target_ms: None,
            })
            .unwrap();
    }
    fn correct(&self, keys: &[String], plan: &str, t: i64) {
        self.state
            .lock_storage()
            .unwrap()
            .correct_blocks(keys, plan, UtcMs(t))
            .unwrap();
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

#[test]
fn midnight_legacy_correction_and_lifetime_agree_with_heatmap() {
    let f = Fixture::new();
    f.plan("QA");
    f.plan("Other");
    let old = f.segment(-5, 5, "shared", false);
    let yesterday = f.segment(-90, -60, "earlier", false);
    f.segment(6, 9, "idle", true);
    f.correct(&[old, yesterday.clone()], "QA", 1);
    let snap = f.snapshot();
    let plan = snap.plans.iter().find(|p| p.id == "QA").unwrap();
    assert_eq!(
        (snap.summary.total_ms, snap.summary.possible_idle_ms),
        (5 * MIN, 3 * MIN)
    );
    assert_eq!((plan.today_ms, plan.total_ms), (5 * MIN, 40 * MIN));
    assert_eq!(snap.activities[0].duration_ms, 5 * MIN);
    assert_eq!(snap.heatmap[166].total_ms, 35 * MIN);
    assert_eq!(snap.heatmap[166].by_plan["QA"], 35 * MIN);
    f.correct(&[yesterday], "Other", 2);
    let updated = f.snapshot();
    assert_eq!(
        updated
            .plans
            .iter()
            .find(|p| p.id == "QA")
            .unwrap()
            .total_ms,
        10 * MIN
    );
    assert_eq!(updated.heatmap[166].by_plan["Other"], 30 * MIN);
}

#[test]
fn activity_ids_survive_refresh_and_batch_correction_moves_the_entire_group() {
    let f = Fixture::new();
    f.plan("QA");
    f.segment(1, 11, "same", false);
    f.segment(20, 30, "same", false);
    let s = f.snapshot();
    let a = &s.activities[0];
    assert_eq!(a.duration_ms, 20 * MIN);
    assert_eq!(a.block_keys.len(), 2);
    f.segment(40, 65, "different", false);
    let again = f.snapshot();
    assert_eq!(
        again
            .activities
            .iter()
            .find(|r| r.detail == "same")
            .unwrap()
            .id,
        a.id
    );
    f.correct(&a.block_keys, "QA", 2);
    let after = f.snapshot();
    assert_eq!(after.plans[0].today_ms, 20 * MIN);
    assert_eq!(after.summary.total_ms, 45 * MIN);
    assert_eq!(
        after.summary.by_category.values().sum::<u64>(),
        after.summary.total_ms
    );
    assert_eq!(
        after
            .activities
            .iter()
            .find(|r| r.detail == "same")
            .unwrap()
            .block_keys,
        a.block_keys
    );
}

#[test]
fn custom_blacklist_is_persisted_published_and_scrubs_the_open_segment() {
    let f = Fixture::new();
    let mut updates = f.state.blacklist.subscribe();
    let mut engine = CoreEngine::new(f.state.rules.clone());
    let signal = |n| SystemSignal::ForegroundChanged {
        utc_ms: UtcMs(n),
        mono_ms: MonoMs(n as u64),
        process_name: Some("fixture.exe".into()),
        title: Redacted::new("privacy-CANARY".into()),
        metadata_json: Some(Redacted::new("private hint".into())),
    };
    engine.handle_signal(signal(1));
    update_privacy_settings(
        &f.state,
        serde_json::from_value(serde_json::json!({"blacklist_keywords":["CANARY"]})).unwrap(),
    )
    .unwrap();
    assert!(updates.has_changed().unwrap());
    let settings = updates.borrow_and_update().clone();
    assert_eq!(
        load_settings_file(&f.state.settings_path).blacklist(),
        settings
    );
    engine.update_blacklist(settings);
    let mut events = engine.handle_signal(signal(2));
    events.extend(engine.handle_signal(SystemSignal::Shutdown {
        utc_ms: UtcMs(5),
        mono_ms: MonoMs(5),
    }));
    assert!(events.iter().any(|e|matches!(e,SideEffect::PersistSegment(s) if s.is_blacklisted && s.title.is_none() && s.process_name.is_none())));
    for e in events {
        if let SideEffect::PersistRawEvent(e) = e {
            assert!(e.title.is_none() && e.process_name.is_none() && e.metadata_json.is_none());
        }
    }
}

#[test]
fn live_state_merges_active_non_idle_and_redacts_blacklisted() -> Result<(), String> {
    let f = Fixture::new();
    f.state
        .lock_storage()?
        .upsert_plan(&Plan {
            id: "plan_alpha".into(),
            name: "Alpha Project".into(),
            description: "Alpha work".into(),
            keywords: vec![],
            repos: vec!["alpha-repo".into()],
            domains: vec![],
            archived: false,
            daily_target_ms: None,
        })
        .map_err(|e| e.to_string())?;

    // Persisted segment: 0..10m on self.date
    f.segment(0, 10, "persisted-work", false);
    let midnight = ledger_days::midnight(f.date)?.0;

    // 1. Live non-idle active segment starting at 10m and pulsing up to 14m
    f.live_tx.send_replace(Some(LiveActivityState {
        process_name: Some("code.exe".into()),
        title: Some("main.rs - alpha-repo - Visual Studio Code".into()),
        category: "开发工具".into(),
        is_blacklisted: false,
        is_idle: false,
        start_utc_ms: UtcMs(midnight + 10 * MIN as i64),
        last_heartbeat_utc_ms: UtcMs(midnight + 14 * MIN as i64),
    }));
    let snap = snapshot_for_date(&f.state, f.date)?;
    assert_eq!(snap.widget.current_label, "Alpha Project");
    assert_eq!(snap.widget.current_status, "tentative");
    assert_eq!(snap.widget.segment_duration_ms, 4 * MIN);
    assert_eq!(snap.widget.today_total_ms, 14 * MIN);
    assert_eq!(snap.summary.total_ms, 10 * MIN);
    assert_eq!(
        snap.summary.identified_ms + snap.summary.unidentified_ms + snap.summary.blacklisted_ms,
        snap.summary.total_ms
    );

    // 2. Live blacklisted window must redact label and mark status as blacklisted
    f.live_tx.send_replace(Some(LiveActivityState {
        process_name: Some("keepassxc.exe".into()),
        title: Some("Secret Vault Password".into()),
        category: "仅计时（黑名单）".into(),
        is_blacklisted: false,
        is_idle: false,
        start_utc_ms: UtcMs(midnight + 10 * MIN as i64),
        last_heartbeat_utc_ms: UtcMs(midnight + 12 * MIN as i64),
    }));
    let snap_blacklisted = snapshot_for_date(&f.state, f.date)?;
    assert_eq!(snap_blacklisted.widget.current_label, "仅计时（黑名单）");
    assert_eq!(snap_blacklisted.widget.current_status, "blacklisted");
    assert!(!snap_blacklisted.widget.current_label.contains("Secret"));
    assert_eq!(snap_blacklisted.widget.segment_duration_ms, 2 * MIN);
    assert_eq!(snap_blacklisted.widget.today_total_ms, 12 * MIN);

    // 3. Idle live state must not inflate active segment or today_total_ms
    f.live_tx.send_replace(Some(LiveActivityState {
        process_name: None,
        title: None,
        category: "可能空闲".into(),
        is_blacklisted: false,
        is_idle: true,
        start_utc_ms: UtcMs(midnight + 12 * MIN as i64),
        last_heartbeat_utc_ms: UtcMs(midnight + 20 * MIN as i64),
    }));
    let snap_idle = snapshot_for_date(&f.state, f.date)?;
    assert_eq!(snap_idle.widget.today_total_ms, 10 * MIN);
    assert_eq!(snap_idle.widget.segment_duration_ms, 10 * MIN);

    // 4. Stale live state earlier than persisted segment must be ignored
    f.live_tx.send_replace(Some(LiveActivityState {
        process_name: Some("code.exe".into()),
        title: Some("main.rs - alpha-repo - Visual Studio Code".into()),
        category: "开发工具".into(),
        is_blacklisted: false,
        is_idle: false,
        start_utc_ms: UtcMs(midnight + 2 * MIN as i64),
        last_heartbeat_utc_ms: UtcMs(midnight + 9 * MIN as i64),
    }));
    let snap_stale = snapshot_for_date(&f.state, f.date)?;
    assert_eq!(snap_stale.widget.today_total_ms, 10 * MIN);
    assert_eq!(snap_stale.widget.current_label, "其他应用");

    Ok(())
}

#[test]
fn retention_purge_materializes_daily_plan_totals_and_preserves_history_and_heatmap(
) -> Result<(), String> {
    let f = Fixture::new();
    let storage = f.state.lock_storage()?;
    storage
        .upsert_plan(&Plan {
            id: "QA".into(),
            name: "QA Plan".into(),
            description: String::new(),
            keywords: vec![],
            repos: vec!["qa-repo".into()],
            domains: vec![],
            archived: false,
            daily_target_ms: None,
        })
        .map_err(|e| e.to_string())?;

    let old_date = f
        .date
        .checked_sub_days(Days::new(40))
        .ok_or_else(|| "invalid old date".to_string())?;
    let recent_date = f
        .date
        .checked_sub_days(Days::new(2))
        .ok_or_else(|| "invalid recent date".to_string())?;

    let old_midnight = ledger_days::midnight(old_date)?.0;
    let recent_midnight = ledger_days::midnight(recent_date)?.0;
    let today_midnight = ledger_days::midnight(f.date)?.0;

    // Old expired day (40 days ago): 25m matched via workspace repo in title + 10m routine browser
    storage
        .insert_segment(&Segment {
            start_utc_ms: UtcMs(old_midnight + 60 * MIN as i64),
            end_utc_ms: UtcMs(old_midnight + 85 * MIN as i64),
            start_mono_ms: MonoMs(100 * MIN),
            end_mono_ms: MonoMs(125 * MIN),
            process_name: Some("code.exe".into()),
            title: Some(Redacted::new(
                "test.rs - qa-repo - Visual Studio Code".into(),
            )),
            category: "开发工具".into(),
            rule_id: Some("dev-editors".into()),
            is_blacklisted: false,
            is_idle: false,
        })
        .map_err(|e| e.to_string())?;
    storage
        .insert_segment(&Segment {
            start_utc_ms: UtcMs(old_midnight + 90 * MIN as i64),
            end_utc_ms: UtcMs(old_midnight + 100 * MIN as i64),
            start_mono_ms: MonoMs(130 * MIN),
            end_mono_ms: MonoMs(140 * MIN),
            process_name: Some("chrome.exe".into()),
            title: Some(Redacted::new("release checklist".into())),
            category: "浏览器".into(),
            rule_id: Some("browsers".into()),
            is_blacklisted: false,
            is_idle: false,
        })
        .map_err(|e| e.to_string())?;

    // Recent retained day (2 days ago): 15m matched to QA
    storage
        .insert_segment(&Segment {
            start_utc_ms: UtcMs(recent_midnight + 60 * MIN as i64),
            end_utc_ms: UtcMs(recent_midnight + 75 * MIN as i64),
            start_mono_ms: MonoMs(200 * MIN),
            end_mono_ms: MonoMs(215 * MIN),
            process_name: Some("code.exe".into()),
            title: Some(Redacted::new(
                "recent.rs - qa-repo - Visual Studio Code".into(),
            )),
            category: "开发工具".into(),
            rule_id: Some("dev-editors".into()),
            is_blacklisted: false,
            is_idle: false,
        })
        .map_err(|e| e.to_string())?;

    // Today: 5m matched to QA
    storage
        .insert_segment(&Segment {
            start_utc_ms: UtcMs(today_midnight + 60 * MIN as i64),
            end_utc_ms: UtcMs(today_midnight + 65 * MIN as i64),
            start_mono_ms: MonoMs(300 * MIN),
            end_mono_ms: MonoMs(305 * MIN),
            process_name: Some("code.exe".into()),
            title: Some(Redacted::new(
                "today.rs - qa-repo - Visual Studio Code".into(),
            )),
            category: "开发工具".into(),
            rule_id: Some("dev-editors".into()),
            is_blacklisted: false,
            is_idle: false,
        })
        .map_err(|e| e.to_string())?;
    drop(storage);

    let snap_before = snapshot_for_date(&f.state, f.date)?;
    let qa_before = snap_before
        .plans
        .iter()
        .find(|p| p.id == "QA")
        .ok_or_else(|| "missing QA plan before purge".to_string())?;
    assert_eq!(
        (qa_before.today_ms, qa_before.total_ms),
        (5 * MIN, 45 * MIN)
    );

    let old_iso = old_date.format("%Y-%m-%d").to_string();
    let old_heat_before = snap_before
        .heatmap
        .iter()
        .find(|h| h.date == old_iso)
        .ok_or_else(|| "missing old day in heatmap before purge".to_string())?;
    assert_eq!(old_heat_before.total_ms, 35 * MIN);
    assert_eq!(old_heat_before.by_plan.get("QA").copied(), Some(25 * MIN));

    // Materialize expired days and purge details older than 30 days.
    let affected = materialize_and_purge_for_date(&f.state.db_path, &f.state.rules, 30, f.date)?;
    assert_eq!(affected, 2);

    // Verify expired segment titles were redacted while recent/today titles remain intact.
    let storage = f.state.lock_storage()?;
    let old_segs = storage
        .query_segments_between(UtcMs(old_midnight), UtcMs(old_midnight + 200 * MIN as i64))
        .map_err(|e| e.to_string())?;
    assert!(old_segs.iter().all(|s| s.title.is_none()));
    let recent_segs = storage
        .query_segments_between(
            UtcMs(recent_midnight),
            UtcMs(recent_midnight + 200 * MIN as i64),
        )
        .map_err(|e| e.to_string())?;
    assert!(recent_segs.iter().all(|s| s.title.is_some()));
    drop(storage);

    // Verify snapshot after purge preserves exact Plan cumulative total and 24-week heatmap without double counting.
    let snap_after = snapshot_for_date(&f.state, f.date)?;
    let qa_after = snap_after
        .plans
        .iter()
        .find(|p| p.id == "QA")
        .ok_or_else(|| "missing QA plan after purge".to_string())?;
    assert_eq!((qa_after.today_ms, qa_after.total_ms), (5 * MIN, 45 * MIN));
    let old_heat_after = snap_after
        .heatmap
        .iter()
        .find(|h| h.date == old_iso)
        .ok_or_else(|| "missing old day in heatmap after purge".to_string())?;
    assert_eq!(old_heat_after.total_ms, 35 * MIN);
    assert_eq!(old_heat_after.by_plan.get("QA").copied(), Some(25 * MIN));

    // Re-running materialization + purge on already-purged days must not overwrite materialized totals with 0.
    let second_affected =
        materialize_and_purge_for_date(&f.state.db_path, &f.state.rules, 30, f.date)?;
    assert_eq!(second_affected, 0);
    let snap_recheck = snapshot_for_date(&f.state, f.date)?;
    let qa_recheck = snap_recheck
        .plans
        .iter()
        .find(|p| p.id == "QA")
        .ok_or_else(|| "missing QA plan after repeat purge".to_string())?;
    assert_eq!(qa_recheck.total_ms, 45 * MIN);

    Ok(())
}

#[test]
fn atomic_write_replaces_settings_and_widget_pos_without_leaving_temp_files() -> Result<(), String>
{
    let f = Fixture::new();

    save_widget_pos(&f.state.pos_path, SavedWidgetPos { x: 120, y: 240 });
    save_widget_pos(&f.state.pos_path, SavedWidgetPos { x: 480, y: 360 });
    let pos_raw = std::fs::read_to_string(&f.state.pos_path).map_err(|e| e.to_string())?;
    let pos: SavedWidgetPos = serde_json::from_str(&pos_raw).map_err(|e| e.to_string())?;
    assert_eq!((pos.x, pos.y), (480, 360));

    update_privacy_settings(
        &f.state,
        PrivacySettingsPatch {
            outbound_level: Some("local_only".into()),
            blacklist_processes: None,
            blacklist_keywords: None,
            text_model_base_url: None,
            text_model_name: None,
            vision_model_base_url: None,
            vision_model_name: None,
            retention_days: Some(14),
            idle_timeout_minutes: Some(10),
            launch_at_startup: Some(false),
            ai_descriptions_enabled: None,
            ..Default::default()
        },
    )?;
    let loaded = load_settings_file(&f.state.settings_path);
    assert_eq!(loaded.outbound_level, "local_only");
    assert_eq!(loaded.retention_days, 14);
    assert_eq!(loaded.idle_timeout_minutes, 10);
    assert!(!loaded.launch_at_startup);

    let leftover_tmp = std::fs::read_dir(&f.dir)
        .map_err(|e| e.to_string())?
        .filter_map(Result::ok)
        .any(|entry| {
            entry
                .file_name()
                .to_str()
                .is_some_and(|name| name.ends_with(".tmp"))
        });
    assert!(!leftover_tmp);

    Ok(())
}

#[test]
fn darkroom_timer_forces_blacklist_until_expired_or_cleared() {
    let f = Fixture::new();
    let now = 1_700_000_000_000_i64;
    assert_eq!(f.state.darkroom_remaining_ms(now), 0);
    assert!(!f.state.effective_blacklist(now).force_all);

    let rem = f.state.set_darkroom_minutes(15, now);
    assert_eq!(rem, 15 * MIN);
    assert_eq!(
        f.state.darkroom_remaining_ms(now + 5 * MIN as i64),
        10 * MIN
    );
    assert!(f.state.effective_blacklist(now + 5 * MIN as i64).force_all);
    assert_eq!(f.state.darkroom_remaining_ms(now + 15 * MIN as i64), 0);
    assert!(!f.state.effective_blacklist(now + 15 * MIN as i64).force_all);

    assert_eq!(f.state.set_darkroom_minutes(0, now + 60_000), 0);
    assert_eq!(f.state.darkroom_remaining_ms(now + 60_000), 0);
    assert!(!f.state.effective_blacklist(now + 60_000).force_all);
}

#[test]
fn deleting_block_reduces_total_ms_and_preserves_conservation() -> Result<(), String> {
    let f = Fixture::new();
    f.plan("QA");
    let k1 = f.segment(10, 25, "task_keep", false);
    let k2 = f.segment(40, 50, "task_delete", false);
    f.correct(&[k1], "QA", 1);
    f.correct(&[k2], "QA", 2);

    let before = f.snapshot();
    assert_eq!(before.blocks.len(), 2);
    assert_eq!(before.summary.total_ms, 25 * MIN);

    let del_block = &before.blocks[1];
    {
        let mut storage = f.state.lock_storage()?;
        storage
            .delete_block_range(
                UtcMs(del_block.start_utc_ms),
                UtcMs(del_block.end_utc_ms),
                Some(&del_block.block_key),
            )
            .map_err(|e| e.to_string())?;
    }

    let after = f.snapshot();
    assert_eq!(after.blocks.len(), 1);
    assert_eq!(after.summary.total_ms, 15 * MIN);
    assert_eq!(
        after.summary.identified_ms + after.summary.unidentified_ms + after.summary.blacklisted_ms,
        after.summary.total_ms
    );
    Ok(())
}

#[test]
fn deleting_plan_removes_goal_but_preserves_recorded_duration() -> Result<(), String> {
    let f = Fixture::new();
    f.plan("QA");
    f.plan("Side");
    let k1 = f.segment(10, 30, "qa_work", false);
    f.correct(&[k1], "QA", 1);

    let before = f.snapshot();
    assert_eq!(before.plans.len(), 2);
    assert_eq!(before.summary.total_ms, 20 * MIN);
    assert_eq!(before.summary.identified_ms, 20 * MIN);

    {
        let mut storage = f.state.lock_storage()?;
        let deleted = storage.delete_plan("QA").map_err(|e| e.to_string())?;
        assert!(deleted);
    }

    let after = f.snapshot();
    assert_eq!(after.plans.len(), 1);
    assert_eq!(after.plans[0].id, "Side");
    assert_eq!(after.summary.total_ms, 20 * MIN);
    assert_eq!(
        after.summary.identified_ms + after.summary.unidentified_ms + after.summary.blacklisted_ms,
        after.summary.total_ms
    );
    Ok(())
}

#[test]
fn default_privacy_settings_are_strictly_local_only() {
    let f = Fixture::new();
    let defaults = load_settings_file(&f.state.settings_path);
    assert_eq!(defaults.outbound_level, "local_only");
    assert!(defaults.text_model_base_url.is_empty());
    assert!(defaults.text_model_name.is_empty());
    assert!(defaults.vision_model_base_url.is_empty());
    assert!(defaults.vision_model_name.is_empty());
    assert!(defaults.ai_descriptions_enabled);
    assert!(!defaults.has_text_api_key);
    assert!(defaults.text_api_key_hint.is_empty());
    assert!(!defaults.has_vision_api_key);
    assert!(defaults.vision_api_key_hint.is_empty());
}

#[test]
fn dpapi_api_key_roundtrip_masking_and_no_plaintext_in_settings_json() -> Result<(), String> {
    let f = Fixture::new();
    let secret = "sk-live-driftguard-9876";

    update_model_api_key(&f.state, "text", secret)?;
    let cur = f.state.current_settings();
    assert!(cur.has_text_api_key);
    assert_eq!(cur.text_api_key_hint, "****9876");
    assert!(!cur.has_vision_api_key);

    // Verify DPAPI roundtrip decrypts exact secret and raw file is not plaintext.
    let decrypted = settings::load_dpapi_api_key(f.state.settings_dir(), "text")?;
    assert_eq!(decrypted.as_deref(), Some(secret));
    let raw_cipher = std::fs::read(f.state.settings_dir().join("text_api_key.dpapi"))
        .map_err(|e| e.to_string())?;
    assert!(!raw_cipher
        .windows(secret.len())
        .any(|w| w == secret.as_bytes()));

    // Save settings.json and verify plaintext secret never leaks into it.
    update_privacy_settings(
        &f.state,
        PrivacySettingsPatch {
            outbound_level: Some("text_only".into()),
            ..Default::default()
        },
    )?;
    let settings_raw =
        std::fs::read_to_string(&f.state.settings_path).map_err(|e| e.to_string())?;
    assert!(!settings_raw.contains(secret));
    assert!(!settings_raw.contains("9876"));

    // Reloading settings file restores DPAPI key status & hint.
    let reloaded = load_settings_file(&f.state.settings_path);
    assert!(reloaded.has_text_api_key);
    assert_eq!(reloaded.text_api_key_hint, "****9876");

    // Clearing key removes secret file and resets status.
    update_model_api_key(&f.state, "text", "   ")?;
    assert!(!f.state.current_settings().has_text_api_key);
    assert!(f.state.current_settings().text_api_key_hint.is_empty());
    assert_eq!(
        settings::load_dpapi_api_key(f.state.settings_dir(), "text")?,
        None
    );

    Ok(())
}

#[test]
fn historical_snapshot_and_export_day_ledger_match_ui_totals() -> Result<(), String> {
    let f = Fixture::new();
    f.plan("Backend");

    // Yesterday: 30m assigned to Backend
    let yesterday_key = f.segment(-120, -90, "api work", false);
    f.correct(&[yesterday_key], "Backend", 1);

    // Today: 15m assigned to Backend
    let today_key = f.segment(10, 25, "today task", false);
    f.correct(&[today_key], "Backend", 2);

    let yesterday_date = f
        .date
        .checked_sub_days(Days::new(1))
        .ok_or_else(|| "invalid yesterday date".to_string())?;
    let parsed = parse_snapshot_date(Some(&yesterday_date.format("%Y-%m-%d").to_string()))?;
    assert_eq!(parsed, yesterday_date);

    let hist_snap = snapshot_for_date(&f.state, parsed)?;
    assert_eq!(
        hist_snap.summary.date,
        yesterday_date.format("%Y-%m-%d").to_string()
    );
    assert_eq!(hist_snap.summary.total_ms, 30 * MIN);
    assert_eq!(hist_snap.summary.identified_ms, 30 * MIN);

    let csv = export::export_snapshot(&hist_snap, "csv")?;
    let csv_lines: Vec<&str> = csv.lines().collect();
    assert_eq!(csv_lines.len(), 2);
    assert!(csv_lines[0].starts_with("date,start_time,end_time,duration_ms"));
    assert!(csv_lines[1].contains("Backend"));
    assert!(csv_lines[1].contains(&(30 * MIN).to_string()));

    let md = export::export_snapshot(&hist_snap, "markdown")?;
    assert!(md.contains(&hist_snap.summary.date));
    assert!(md.contains("30m"));
    assert!(md.contains("Backend"));

    assert!(export::export_snapshot(&hist_snap, "xml").is_err());
    Ok(())
}

#[test]
fn plan_daily_target_ms_persists_in_snapshot() -> Result<(), String> {
    let f = Fixture::new();
    {
        let storage = f.state.lock_storage()?;
        storage
            .upsert_plan(&Plan {
                id: "plan_target".into(),
                name: "Deep Work".into(),
                description: "Focused coding".into(),
                keywords: vec![],
                repos: vec![],
                domains: vec![],
                archived: false,
                daily_target_ms: Some(120 * MIN),
            })
            .map_err(|e| e.to_string())?;
    }
    let snap = f.snapshot();
    let plan = snap
        .plans
        .iter()
        .find(|p| p.id == "plan_target")
        .ok_or_else(|| "missing plan_target".to_string())?;
    assert_eq!(plan.daily_target_ms, Some(120 * MIN));
    Ok(())
}

#[test]
fn auto_attribution_priority_and_summary_merge_respects_user_and_rules() -> Result<(), String> {
    let f = Fixture::new();
    {
        let storage = f.state.lock_storage()?;
        storage
            .upsert_plan(&Plan {
                id: "plan_ai".into(),
                name: "AI Goal".into(),
                description: String::new(),
                keywords: vec![],
                repos: vec!["det-repo".into()],
                domains: vec![],
                archived: false,
                daily_target_ms: None,
            })
            .map_err(|e| e.to_string())?;
        storage
            .upsert_plan(&Plan {
                id: "plan_user".into(),
                name: "User Goal".into(),
                description: String::new(),
                keywords: vec![],
                repos: vec![],
                domains: vec![],
                archived: false,
                daily_target_ms: None,
            })
            .map_err(|e| e.to_string())?;
    }

    // Block 1: unidentified locally -> AI auto_attribution should win and attach summary
    let b1 = f.segment(10, 25, "ambiguous notes", false);
    // Block 2: user corrected -> user_correction must win over AI auto_attribution
    let b2 = f.segment(40, 55, "user corrected notes", false);
    f.correct(std::slice::from_ref(&b2), "plan_user", 10);

    {
        let mut storage = f.state.lock_storage()?;
        storage
            .upsert_auto_attribution(&dg_storage::StoredAutoAttribution {
                block_key: b1.clone(),
                plan_id: "plan_ai".into(),
                duration_ms: 15 * MIN,
                status: "final".into(),
                source: "text_llm".into(),
                confidence: 0.91,
                evidence: "LLM matched project notes".into(),
                summary: Some("整理 AI Goal 需求文档".into()),
            })
            .map_err(|e| e.to_string())?;
        storage
            .upsert_auto_attribution(&dg_storage::StoredAutoAttribution {
                block_key: b2.clone(),
                plan_id: "plan_ai".into(),
                duration_ms: 15 * MIN,
                status: "final".into(),
                source: "text_llm".into(),
                confidence: 0.95,
                evidence: "LLM guess".into(),
                summary: Some("不应该覆盖用户修正".into()),
            })
            .map_err(|e| e.to_string())?;
    }

    let snap = f.snapshot();
    let blk1 = snap
        .blocks
        .iter()
        .find(|b| b.block_key == b1)
        .ok_or_else(|| "missing b1".to_string())?;
    assert_eq!(blk1.attributions[0].plan_id, "plan_ai");
    assert_eq!(blk1.attributions[0].source, "text_llm");
    assert_eq!(
        blk1.attributions[0].summary.as_deref(),
        Some("整理 AI Goal 需求文档")
    );

    let blk2 = snap
        .blocks
        .iter()
        .find(|b| b.block_key == b2)
        .ok_or_else(|| "missing b2".to_string())?;
    assert_eq!(blk2.attributions[0].plan_id, "plan_user");
    assert_eq!(blk2.attributions[0].source, "user_correction");
    assert_eq!(blk2.attributions[0].summary, None);

    Ok(())
}

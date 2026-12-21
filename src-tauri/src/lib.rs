//! Tauri 2 Windows desktop shell for DriftGuard.
//!
//! Architecture:
//! - Frameless transparent `widget` window supporting 13 preset skins & 4 desktop dock modes
//!   (`free`, `edge_dock`, `top_island`, `hotkey_only`).
//! - On-demand `main` window (closing destroys its WebView2 instance to stay <120MB RAM).
//! - Always-on Rust background actor (`WinCollector` + `Runtime` + SQLite WAL).
//! - System tray + global shortcut (`Alt+D`) + fullscreen auto-hide (`SHQueryUserNotificationState`).

#![forbid(unsafe_code)]

mod ai_worker;
mod cloud_sync;
mod export;
mod ledger_days;
#[cfg(test)]
mod ledger_tests;
mod settings;

use chrono::{Days, Duration as ChronoDuration, Local, NaiveDate};
use dg_core::rules::BlacklistSettings;
use dg_core::{
    classify_activity, extract_context, AttributionStatus, CoreEngine, MatchKind, Plan, Redacted,
    RulesConfig, Segment, SystemSignal, Todo, UtcMs,
};
use dg_runtime::{IdleProbe, LiveActivityState, Runtime};
use dg_storage::{DailyPlanTotalRow, Storage, TodoRow};
use dg_win::{is_fullscreen_app_active, now_utc_and_mono, WinCollector, WinIdleProbe};
use serde::{Deserialize, Serialize};
use settings::{
    atomic_write_file, load_settings_file, refresh_api_key_hints, save_dpapi_api_key,
    save_settings_file, PrivacySettingsDto, PrivacySettingsPatch,
};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, PhysicalPosition, State, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder,
};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};
use tauri_plugin_updater::UpdaterExt;
use tokio::sync::mpsc;
use tracing::{info, warn};

const DEFAULT_RULES_TOML: &str = include_str!("../../configs/rules.toml");

struct DesktopIdleProbe(WinIdleProbe);

impl IdleProbe for DesktopIdleProbe {
    fn probe(&self) -> (bool, bool) {
        self.0.probe()
    }
}

#[derive(Debug, Clone, Deserialize)]
struct AddPlanInput {
    name: String,
    description: String,
    repos: Vec<String>,
    domains: Vec<String>,
    keywords: Vec<String>,
    #[serde(default)]
    daily_target_ms: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
struct UpdatePlanInput {
    id: String,
    name: String,
    description: String,
    repos: Vec<String>,
    domains: Vec<String>,
    keywords: Vec<String>,
    #[serde(default)]
    daily_target_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct DailySummaryDto {
    pub(crate) date: String,
    pub(crate) total_ms: u64,
    pub(crate) identified_ms: u64,
    pub(crate) unidentified_ms: u64,
    pub(crate) blacklisted_ms: u64,
    pub(crate) possible_idle_ms: u64,
    pub(crate) tentative_ms: u64,
    pub(crate) by_category: BTreeMap<String, u64>,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct AttributionDto {
    pub(crate) plan_id: String,
    pub(crate) plan_name: String,
    pub(crate) duration_ms: u64,
    pub(crate) status: String,
    pub(crate) source: String,
    pub(crate) confidence: f32,
    pub(crate) evidence: String,
    pub(crate) summary: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct InterleaveTagDto {
    pub(crate) label: String,
    pub(crate) duration_ms: u64,
    pub(crate) switch_count: u32,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct BuiltBlockDto {
    pub(crate) block_key: String,
    pub(crate) start_utc_ms: i64,
    pub(crate) end_utc_ms: i64,
    pub(crate) duration_ms: u64,
    pub(crate) attributions: Vec<AttributionDto>,
    pub(crate) interleave_summary: Vec<InterleaveTagDto>,
    pub(crate) segment_count: usize,
    pub(crate) is_idle: bool,
    pub(crate) is_blacklisted: bool,
    pub(crate) unidentified: bool,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct PlanDto {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) description: String,
    pub(crate) keywords: Vec<String>,
    pub(crate) repos: Vec<String>,
    pub(crate) domains: Vec<String>,
    pub(crate) daily_target_ms: Option<u64>,
    pub(crate) today_ms: u64,
    pub(crate) total_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
struct TodoDto {
    id: String,
    title: String,
    due_date: Option<String>,
    plan_id: Option<String>,
    completed: bool,
}

#[derive(Debug, Clone, Serialize)]
struct RuleCacheEntryDto {
    feature_key: String,
    plan_id: String,
    source: String,
    hit_count: u32,
    status: String,
}

#[derive(Debug, Clone, Serialize)]
struct OutboundLogDto {
    id: String,
    utc_ms: i64,
    time_range: String,
    model: String,
    mode: String,
    tokens: u64,
    estimated_cost_cny: f64,
    apps: Vec<String>,
    hints: Vec<String>,
    redacted_items: Vec<String>,
    redacted_payload: String,
    result_summary: String,
}

#[derive(Debug, Clone, Serialize)]
struct ActivityBreakdownItemDto {
    id: String,
    app: String,
    detail: String,
    duration_ms: u64,
    plan_id: String,
    plan_name: String,
    block_key: String,
    block_keys: Vec<String>,
    is_unidentified: bool,
}

#[derive(Debug, Clone, Serialize)]
struct HeatmapDayDto {
    date: String,
    total_ms: u64,
    by_plan: BTreeMap<String, u64>,
}

#[derive(Debug, Clone, Serialize)]
struct TopPlanDto {
    id: String,
    name: String,
    today_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
struct WidgetStateDto {
    current_label: String,
    current_status: String,
    segment_duration_ms: u64,
    today_total_ms: u64,
    top_plans: Vec<TopPlanDto>,
    darkroom_remaining_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct AppSnapshotDto {
    pub(crate) summary: DailySummaryDto,
    pub(crate) blocks: Vec<BuiltBlockDto>,
    pub(crate) plans: Vec<PlanDto>,
    todos: Vec<TodoDto>,
    rule_cache: Vec<RuleCacheEntryDto>,
    outbound_logs: Vec<OutboundLogDto>,
    activities: Vec<ActivityBreakdownItemDto>,
    heatmap: Vec<HeatmapDayDto>,
    settings: PrivacySettingsDto,
    widget: WidgetStateDto,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
struct SavedWidgetPos {
    x: i32,
    y: i32,
}

fn save_widget_pos(path: &Path, pos: SavedWidgetPos) {
    if let Ok(json) = serde_json::to_vec(&pos) {
        if let Err(err) = atomic_write_file(path, &json) {
            warn!(%err, "failed to save widget position atomically");
        }
    }
}

pub(crate) struct DesktopState {
    blacklist: tokio::sync::watch::Sender<BlacklistSettings>,
    pub(crate) live_state: tokio::sync::watch::Receiver<Option<LiveActivityState>>,
    history: Mutex<ledger_days::History>,
    storage: Mutex<Storage>,
    db_path: PathBuf,
    settings_path: PathBuf,
    pos_path: PathBuf,
    pub(crate) rules: RulesConfig,
    settings: Mutex<PrivacySettingsDto>,
    darkroom_until_utc_ms: Arc<AtomicI64>,
    user_wants_visible: Arc<AtomicBool>,
    hidden_by_fullscreen: Arc<AtomicBool>,
    dock_mode: Mutex<String>,
}

impl DesktopState {
    pub(crate) fn lock_storage(&self) -> Result<MutexGuard<'_, Storage>, String> {
        self.storage
            .lock()
            .map_err(|_| "storage lock unavailable".to_string())
    }

    pub(crate) fn settings_dir(&self) -> &Path {
        self.settings_path
            .parent()
            .unwrap_or_else(|| Path::new("."))
    }

    pub(crate) fn current_settings(&self) -> PrivacySettingsDto {
        self.settings.lock().map(|g| g.clone()).unwrap_or_default()
    }

    pub(crate) fn darkroom_remaining_ms(&self, now_utc_ms: i64) -> u64 {
        let until = self.darkroom_until_utc_ms.load(Ordering::SeqCst);
        if until > now_utc_ms {
            u64::try_from(until.saturating_sub(now_utc_ms)).unwrap_or(0)
        } else {
            0
        }
    }

    fn effective_blacklist(&self, now_utc_ms: i64) -> BlacklistSettings {
        let mut bl = self.current_settings().blacklist();
        if self.darkroom_remaining_ms(now_utc_ms) > 0 {
            bl.force_all = true;
        }
        bl
    }

    fn publish_effective_blacklist(&self, now_utc_ms: i64) {
        let bl = self.effective_blacklist(now_utc_ms);
        self.blacklist.send_if_modified(|cur| {
            if *cur == bl {
                false
            } else {
                *cur = bl;
                true
            }
        });
    }

    fn set_darkroom_minutes(&self, minutes: u32, now_utc_ms: i64) -> u64 {
        if minutes == 0 {
            self.darkroom_until_utc_ms.store(0, Ordering::SeqCst);
            self.publish_effective_blacklist(now_utc_ms);
            return 0;
        }
        let duration_ms = i64::from(minutes).saturating_mul(60_000);
        let until = now_utc_ms.saturating_add(duration_ms);
        self.darkroom_until_utc_ms.store(until, Ordering::SeqCst);
        self.publish_effective_blacklist(now_utc_ms);
        u64::try_from(duration_ms).unwrap_or(0)
    }
}

fn browser_pairing_token() -> std::io::Result<String> {
    use std::io::Write;
    let path = data_dir().join("browser-token.txt");
    if path.exists() {
        let token = std::fs::read_to_string(path)?;
        let token = token.trim();
        if token.len() != 64 || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(std::io::Error::other("invalid browser pairing token file"));
        }
        return Ok(token.to_owned());
    }
    let mut bytes = [0_u8; 32];
    getrandom::fill(&mut bytes).map_err(|_| std::io::Error::other("random source unavailable"))?;
    let token: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    std::fs::File::create_new(path)?.write_all(token.as_bytes())?;
    Ok(token)
}

fn data_dir() -> PathBuf {
    if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
        PathBuf::from(local_app_data).join("DriftGuard")
    } else {
        PathBuf::from("data")
    }
}

fn parse_snapshot_date(date: Option<&str>) -> Result<NaiveDate, String> {
    match date.map(str::trim).filter(|s| !s.is_empty()) {
        None => Ok(Local::now().date_naive()),
        Some(raw) => NaiveDate::parse_from_str(raw, "%Y-%m-%d")
            .map_err(|e| format!("invalid date '{raw}' (expected YYYY-MM-DD): {e}")),
    }
}

pub(crate) fn emit_ledger_updated(app: &AppHandle) {
    let _ = app.emit("ledger-updated", ());
}

fn build_snapshot(state: &DesktopState) -> Result<AppSnapshotDto, String> {
    snapshot_for_date(state, Local::now().date_naive())
}

fn snapshot_for_date(state: &DesktopState, today: NaiveDate) -> Result<AppSnapshotDto, String> {
    let storage = state.lock_storage()?;
    let _read = storage.read_transaction().map_err(|e| e.to_string())?;
    let date_iso = today.format("%Y-%m-%d").to_string();

    let day_start = ledger_days::midnight(today)?;
    let day_end = ledger_days::midnight(today.succ_opt().ok_or("date overflow")?)?;
    let raw = storage
        .query_segments_between(day_start, day_end)
        .map_err(|e| e.to_string())?;
    let day = ledger_days::split_days(&raw, day_start.0, day_end.0)?
        .remove(&today)
        .unwrap_or_default();
    let segments = &day.segments;
    let plans_raw = storage
        .list_plans(false)
        .map_err(|e| format!("list plans: {e}"))?;
    let todos_raw = storage
        .list_todos()
        .map_err(|e| format!("list todos: {e}"))?;
    let rule_cache = storage
        .load_rule_cache()
        .map_err(|e| format!("load rule cache: {e}"))?;
    let corrections = storage
        .list_user_corrections()
        .map_err(|e| format!("list corrections: {e}"))?;
    let auto_attributions = storage
        .list_auto_attributions()
        .map_err(|e| format!("list auto attributions: {e}"))?;
    let outbound_raw = storage
        .query_outbound_logs_between(day_start, day_end)
        .map_err(|e| format!("query outbound logs: {e}"))?;

    let core_todos: Vec<Todo> = todos_raw
        .iter()
        .map(|t| Todo {
            id: t.id.clone(),
            title: t.title.clone(),
            due_date: t.due_date.clone(),
            plan_id: t.plan_id.clone(),
            completed: t.completed,
        })
        .collect();

    let inputs = ledger_days::AttributionInputs {
        plans: &plans_raw,
        todos: &core_todos,
        cache: &rule_cache,
        rules: &state.rules,
        corrections: &corrections,
        auto_attributions: &auto_attributions,
    };
    let final_blocks = inputs.settle(&day);
    let ai_summary_map: HashMap<&str, (&str, Option<&str>)> = auto_attributions
        .iter()
        .map(|a| {
            (
                a.block_key.as_str(),
                (a.plan_id.as_str(), a.summary.as_deref()),
            )
        })
        .collect();
    let plan_name_map: HashMap<&str, &str> = plans_raw
        .iter()
        .map(|p| (p.id.as_str(), p.name.as_str()))
        .collect();

    let mut total_ms: u64 = 0;
    let mut identified_ms: u64 = 0;
    let mut unidentified_ms: u64 = 0;
    let mut blacklisted_ms: u64 = 0;
    let mut possible_idle_ms: u64 = 0;
    let mut tentative_ms: u64 = 0;
    let mut by_category: BTreeMap<String, u64> = BTreeMap::new();
    let mut plan_today_ms: HashMap<String, u64> = HashMap::new();

    for seg in segments {
        if seg.is_idle {
            possible_idle_ms = possible_idle_ms.saturating_add(seg.duration_ms());
        }
    }

    let mut block_dtos = Vec::with_capacity(final_blocks.len());
    for bb in &final_blocks {
        if bb.block.merge_reason == "idle_block" {
            continue;
        }
        let dur = bb.duration_ms();
        let is_blacklisted = bb
            .attributions
            .iter()
            .any(|a| a.plan_id == "category:仅计时（黑名单）")
            || bb.block.merge_reason == "blacklisted_block";
        let is_unidentified = !is_blacklisted
            && bb
                .attributions
                .iter()
                .all(|a| a.plan_id == "unidentified" || a.plan_id == "category:未识别");

        total_ms = total_ms.saturating_add(dur);
        if is_blacklisted {
            blacklisted_ms = blacklisted_ms.saturating_add(dur);
            *by_category
                .entry("仅计时（黑名单）".to_string())
                .or_insert(0) += dur;
        } else {
            for attr in &bb.attributions {
                let is_unk = attr.plan_id == "unidentified" || attr.plan_id == "category:未识别";
                let display_name = if is_unk {
                    "待归类时间".to_string()
                } else if let Some(name) = plan_name_map.get(attr.plan_id.as_str()) {
                    (*name).to_string()
                } else if let Some(stripped) = attr.plan_id.strip_prefix("category:") {
                    stripped.to_string()
                } else {
                    attr.plan_id.clone()
                };

                if is_unk {
                    unidentified_ms = unidentified_ms.saturating_add(attr.duration_ms);
                } else {
                    identified_ms = identified_ms.saturating_add(attr.duration_ms);
                    if plan_name_map.contains_key(attr.plan_id.as_str()) {
                        *plan_today_ms.entry(attr.plan_id.clone()).or_insert(0) += attr.duration_ms;
                    }
                }
                if attr.status == AttributionStatus::Tentative {
                    tentative_ms = tentative_ms.saturating_add(attr.duration_ms);
                }
                *by_category.entry(display_name).or_insert(0) += attr.duration_ms;
            }
        }

        let attr_dtos: Vec<AttributionDto> = bb
            .attributions
            .iter()
            .map(|a| {
                let is_unk = a.plan_id == "unidentified" || a.plan_id == "category:未识别";
                let label = if is_unk {
                    "待归类时间".to_string()
                } else if let Some(name) = plan_name_map.get(a.plan_id.as_str()) {
                    (*name).to_string()
                } else if let Some(stripped) = a.plan_id.strip_prefix("category:") {
                    stripped.to_string()
                } else {
                    a.plan_id.clone()
                };
                let summary = ai_summary_map.get(bb.block_key.as_str()).and_then(
                    |(ai_plan_id, ai_summary)| {
                        let is_ai_source = matches!(
                            a.source,
                            dg_core::AttributionSource::TextLlm
                                | dg_core::AttributionSource::VisionLlm
                        );
                        if is_ai_source || *ai_plan_id == a.plan_id.as_str() {
                            (*ai_summary).map(str::to_owned)
                        } else {
                            None
                        }
                    },
                );
                AttributionDto {
                    plan_id: if is_unk {
                        "unidentified".to_string()
                    } else {
                        a.plan_id.clone()
                    },
                    plan_name: label,
                    duration_ms: a.duration_ms,
                    status: match a.status {
                        AttributionStatus::Final => "final".to_string(),
                        AttributionStatus::Tentative => "tentative".to_string(),
                    },
                    source: a.source.as_str().to_string(),
                    confidence: a.confidence,
                    evidence: a.evidence.clone(),
                    summary,
                }
            })
            .collect();

        block_dtos.push(BuiltBlockDto {
            block_key: bb.block_key.clone(),
            start_utc_ms: bb.block.start_utc_ms.as_i64(),
            end_utc_ms: bb.block.end_utc_ms.as_i64(),
            duration_ms: dur,
            attributions: attr_dtos,
            interleave_summary: bb
                .interleave_summary
                .iter()
                .map(|t| InterleaveTagDto {
                    label: t.label.clone(),
                    duration_ms: t.duration_ms,
                    switch_count: t.switch_count,
                })
                .collect(),
            segment_count: bb.segment_count,
            is_idle: false,
            is_blacklisted,
            unidentified: is_unidentified,
        });
    }

    // Aggregate top concrete activities from today's non-idle segments
    let mut act_map = BTreeMap::new();
    for seg in segments
        .iter()
        .filter(|s| !s.is_idle && s.duration_ms() > 0)
    {
        let app = if seg.is_blacklisted {
            "私密活动".to_string()
        } else {
            seg.process_name
                .clone()
                .unwrap_or_else(|| "未知进程".into())
        };
        let detail = if seg.is_blacklisted {
            "仅计时".to_string()
        } else {
            seg.title
                .as_ref()
                .map(|t| t.expose().to_owned())
                .filter(|t| !t.trim().is_empty())
                .unwrap_or_else(|| seg.category.clone())
        };
        let Some(block) = block_dtos
            .iter()
            .find(|b| seg.start_utc_ms.0 >= b.start_utc_ms && seg.start_utc_ms.0 < b.end_utc_ms)
        else {
            continue;
        };
        let Some(first) = block.attributions.first() else {
            continue;
        };
        let plan_id = if block.is_blacklisted {
            "blacklisted".to_string()
        } else {
            first.plan_id.clone()
        };
        let key = (app, detail, plan_id);
        let row = act_map
            .entry(key.clone())
            .or_insert_with(|| ActivityBreakdownItemDto {
                id: format!("activity:{}:{}", seg.start_utc_ms.0, seg.start_mono_ms.0),
                app: key.0,
                detail: key.1.chars().take(48).collect(),
                plan_id: key.2,
                plan_name: first.plan_name.clone(),
                duration_ms: 0,
                block_key: block.block_key.clone(),
                block_keys: Vec::new(),
                is_unidentified: block.unidentified,
            });
        row.duration_ms += seg.duration_ms();
        if row.block_keys.last() != Some(&block.block_key) {
            row.block_keys.push(block.block_key.clone());
        }
    }
    let mut activities = act_map.into_values().collect::<Vec<_>>();
    activities.sort_by_key(|a| std::cmp::Reverse(a.duration_ms));
    activities.truncate(12);
    let mut history = state
        .history
        .lock()
        .map_err(|_| "history lock unavailable")?;
    history.refresh(&storage, day_start, &inputs)?;
    let mut heatmap = Vec::with_capacity(168);
    for offset in (0..168).rev() {
        let d = today - ChronoDuration::days(offset);
        let iso = d.format("%Y-%m-%d").to_string();
        let (ms, by_plan) = if offset == 0 {
            (
                total_ms,
                plan_today_ms.iter().map(|(k, v)| (k.clone(), *v)).collect(),
            )
        } else {
            history.days.get(&d).cloned().unwrap_or_default()
        };
        heatmap.push(HeatmapDayDto {
            date: iso,
            total_ms: ms,
            by_plan,
        });
    }

    let latest_block = block_dtos.last();
    let (base_label, base_status, base_seg_dur_ms) = if let Some(lb) = latest_block {
        let first = lb.attributions.first();
        (
            first
                .map(|a| a.plan_name.clone())
                .unwrap_or_else(|| "记录中".to_string()),
            if lb.is_blacklisted {
                "blacklisted".to_string()
            } else {
                first
                    .map(|a| a.status.clone())
                    .unwrap_or_else(|| "final".to_string())
            },
            lb.duration_ms,
        )
    } else {
        ("等待记录".to_string(), "final".to_string(), 0)
    };
    let (current_label, current_status, segment_duration_ms, widget_today_total_ms) =
        merge_live_state_into_widget(
            state,
            day_start,
            day_end,
            &raw,
            &plans_raw,
            &core_todos,
            &rule_cache,
            total_ms,
            base_label,
            base_status,
            base_seg_dur_ms,
        );
    let now_utc = now_utc_and_mono().0.as_i64();
    let darkroom_remaining_ms = state.darkroom_remaining_ms(now_utc);
    let (current_label, current_status) = if darkroom_remaining_ms > 0 {
        ("暗房仅计时".to_string(), "blacklisted".to_string())
    } else {
        (current_label, current_status)
    };

    let plan_dtos: Vec<PlanDto> = plans_raw
        .into_iter()
        .map(|p| {
            let today_ms = plan_today_ms.get(&p.id).copied().unwrap_or(0);
            let total_ms = today_ms + history.totals.get(&p.id).copied().unwrap_or(0);
            PlanDto {
                id: p.id,
                name: p.name,
                description: p.description,
                keywords: p.keywords,
                repos: p.repos,
                domains: p.domains,
                daily_target_ms: p.daily_target_ms,
                today_ms,
                total_ms,
            }
        })
        .collect();

    let mut top_plans: Vec<TopPlanDto> = plan_dtos
        .iter()
        .map(|p| TopPlanDto {
            id: p.id.clone(),
            name: p.name.clone(),
            today_ms: p.today_ms,
        })
        .collect();
    top_plans.sort_by_key(|a| std::cmp::Reverse(a.today_ms));
    top_plans.truncate(3);

    let outbound_logs: Vec<OutboundLogDto> = outbound_raw
        .into_iter()
        .map(|row| OutboundLogDto {
            id: format!("out_{}", row.id),
            utc_ms: row.utc_ms.as_i64(),
            time_range: "已记录时段".to_string(),
            model: row.model,
            mode: row.mode,
            tokens: row.tokens,
            estimated_cost_cny: (row.tokens as f64) * 0.000_001_6,
            apps: vec!["已脱敏摘要".to_string()],
            hints: vec![row.result_summary.clone()],
            redacted_items: vec!["敏感路径与黑名单上下文已自动剥离".to_string()],
            redacted_payload: row.redacted_payload,
            result_summary: row.result_summary,
        })
        .collect();

    Ok(AppSnapshotDto {
        summary: DailySummaryDto {
            date: date_iso,
            total_ms,
            identified_ms,
            unidentified_ms,
            blacklisted_ms,
            possible_idle_ms,
            tentative_ms,
            by_category,
        },
        blocks: block_dtos,
        plans: plan_dtos,
        todos: todos_raw
            .into_iter()
            .map(|t| TodoDto {
                id: t.id,
                title: t.title,
                due_date: t.due_date,
                plan_id: t.plan_id,
                completed: t.completed,
            })
            .collect(),
        rule_cache: rule_cache
            .entries()
            .map(|e| RuleCacheEntryDto {
                feature_key: e.feature_key.clone(),
                plan_id: e.plan_id.clone(),
                source: e.source.as_str().to_string(),
                hit_count: e.hit_count,
                status: e.status.as_str().to_string(),
            })
            .collect(),
        outbound_logs,
        activities,
        heatmap,
        settings: state.current_settings(),
        widget: WidgetStateDto {
            current_label,
            current_status,
            segment_duration_ms,
            today_total_ms: widget_today_total_ms,
            top_plans,
            darkroom_remaining_ms,
        },
    })
}

#[allow(clippy::too_many_arguments)]
fn merge_live_state_into_widget(
    state: &DesktopState,
    day_start: UtcMs,
    day_end: UtcMs,
    raw: &[Segment],
    plans: &[Plan],
    todos: &[Todo],
    rule_cache: &dg_core::RuleCache,
    total_ms: u64,
    mut current_label: String,
    mut current_status: String,
    mut segment_duration_ms: u64,
) -> (String, String, u64, u64) {
    let mut today_total_ms = total_ms;
    let live_opt = state.live_state.borrow().clone();
    let Some(live) = live_opt else {
        return (
            current_label,
            current_status,
            segment_duration_ms,
            today_total_ms,
        );
    };
    if live.is_idle {
        return (
            current_label,
            current_status,
            segment_duration_ms,
            today_total_ms,
        );
    }

    let live_start = live.start_utc_ms.as_i64();
    let live_hb = live.last_heartbeat_utc_ms.as_i64().max(live_start);
    if live_start >= day_end.as_i64() || live_hb < day_start.as_i64() {
        return (
            current_label,
            current_status,
            segment_duration_ms,
            today_total_ms,
        );
    }
    if live_hb == day_start.as_i64() && live_start < day_start.as_i64() {
        return (
            current_label,
            current_status,
            segment_duration_ms,
            today_total_ms,
        );
    }

    let last_persisted_end = raw.iter().map(|s| s.end_utc_ms.as_i64()).max();
    let covers_after_persisted =
        last_persisted_end.is_none_or(|p_end| live_hb > p_end || live_start >= p_end);
    if !covers_after_persisted {
        return (
            current_label,
            current_status,
            segment_duration_ms,
            today_total_ms,
        );
    }

    let mut effective_rules = state.rules.clone();
    effective_rules.blacklist = state.effective_blacklist(now_utc_and_mono().0.as_i64());
    let is_blacklisted = live.is_blacklisted
        || effective_rules.is_blacklisted(
            live.process_name.as_deref(),
            live.title.as_deref().unwrap_or(""),
        );

    if is_blacklisted {
        current_label = "仅计时（黑名单）".to_string();
        current_status = "blacklisted".to_string();
    } else {
        let title_redacted = live.title.as_ref().map(|t| Redacted::new(t.clone()));
        let ctx = extract_context(live.process_name.as_deref(), title_redacted.as_ref(), None);
        let decision = classify_activity(&ctx, plans, todos, rule_cache, &state.rules);
        current_label = match &decision.kind {
            MatchKind::Plan { plan_name, .. } => plan_name.clone(),
            MatchKind::CategoryOnly { category, .. } => category.clone(),
            MatchKind::Unidentified => "待归类时间".to_string(),
        };
        current_status = "tentative".to_string();
    }

    segment_duration_ms = u64::try_from(live_hb.saturating_sub(live_start)).unwrap_or(0);
    let unpersisted_start = live_start
        .max(day_start.as_i64())
        .max(last_persisted_end.unwrap_or(day_start.as_i64()));
    let clipped_end = live_hb.min(day_end.as_i64());
    let added_today_ms = u64::try_from(clipped_end.saturating_sub(unpersisted_start)).unwrap_or(0);
    today_total_ms = today_total_ms.saturating_add(added_today_ms);

    (
        current_label,
        current_status,
        segment_duration_ms,
        today_total_ms,
    )
}

fn retention_cutoff_utc_ms(today: NaiveDate, retention_days: u32) -> Result<UtcMs, String> {
    let cutoff_date = today
        .checked_sub_days(Days::new(u64::from(retention_days)))
        .ok_or_else(|| "retention cutoff date overflow".to_string())?;
    ledger_days::midnight(cutoff_date)
}

fn materialize_and_purge_at_cutoff(
    db_path: &Path,
    rules: &RulesConfig,
    retention_days: u32,
    cutoff_utc_ms: UtcMs,
) -> Result<usize, String> {
    if retention_days == 0 {
        return Ok(0);
    }
    let storage = Storage::open(db_path).map_err(|e| format!("open db failed: {e}"))?;
    let segments = storage
        .query_segments_between(UtcMs(i64::MIN), cutoff_utc_ms)
        .map_err(|e| format!("query expired segments: {e}"))?;

    if !segments.is_empty() {
        let plans_raw = storage
            .list_plans(false)
            .map_err(|e| format!("list plans: {e}"))?;
        let todos_raw = storage
            .list_todos()
            .map_err(|e| format!("list todos: {e}"))?;
        let rule_cache = storage
            .load_rule_cache()
            .map_err(|e| format!("load rule cache: {e}"))?;
        let corrections = storage
            .list_user_corrections()
            .map_err(|e| format!("list corrections: {e}"))?;
        let auto_attributions = storage
            .list_auto_attributions()
            .map_err(|e| format!("list auto attributions: {e}"))?;
        let core_todos: Vec<Todo> = todos_raw
            .iter()
            .map(|t| Todo {
                id: t.id.clone(),
                title: t.title.clone(),
                due_date: t.due_date.clone(),
                plan_id: t.plan_id.clone(),
                completed: t.completed,
            })
            .collect();
        let inputs = ledger_days::AttributionInputs {
            plans: &plans_raw,
            todos: &core_todos,
            cache: &rule_cache,
            rules,
            corrections: &corrections,
            auto_attributions: &auto_attributions,
        };
        let existing_dates: HashSet<String> = storage
            .query_daily_plan_totals_between("0000-01-01", "9999-12-31")
            .map_err(|e| format!("query existing daily plan totals: {e}"))?
            .into_iter()
            .map(|row| row.date_iso)
            .collect();

        let days = ledger_days::split_days(&segments, i64::MIN, cutoff_utc_ms.as_i64())?;
        let mut rows_to_upsert = Vec::new();
        for (date, day) in days {
            let date_iso = date.format("%Y-%m-%d").to_string();
            let has_unpurged_titles = day
                .segments
                .iter()
                .any(|s| !s.is_idle && !s.is_blacklisted && s.title.is_some());
            if existing_dates.contains(&date_iso) && !has_unpurged_titles {
                continue;
            }
            let mut by_bucket: BTreeMap<String, u64> = BTreeMap::new();
            for bb in inputs.settle(&day) {
                if bb.block.merge_reason == "idle_block" {
                    continue;
                }
                for attr in bb.attributions {
                    if attr.duration_ms == 0 {
                        continue;
                    }
                    let bucket_id = if attr.plan_id == "category:未识别" {
                        "unidentified".to_string()
                    } else {
                        attr.plan_id
                    };
                    *by_bucket.entry(bucket_id).or_insert(0) += attr.duration_ms;
                }
            }
            for (plan_id, duration_ms) in by_bucket {
                rows_to_upsert.push(DailyPlanTotalRow {
                    date_iso: date_iso.clone(),
                    plan_id,
                    duration_ms,
                });
            }
        }
        storage
            .upsert_daily_plan_totals(&rows_to_upsert)
            .map_err(|e| format!("upsert daily plan totals: {e}"))?;
    }

    storage
        .purge_expired_details(retention_days, cutoff_utc_ms)
        .map_err(|e| format!("purge expired details: {e}"))
}

fn materialize_and_purge_for_date(
    db_path: &Path,
    rules: &RulesConfig,
    retention_days: u32,
    today: NaiveDate,
) -> Result<usize, String> {
    if retention_days == 0 {
        return Ok(0);
    }
    let cutoff_utc_ms = retention_cutoff_utc_ms(today, retention_days)?;
    materialize_and_purge_at_cutoff(db_path, rules, retention_days, cutoff_utc_ms)
}

fn position_widget_for_mode(win: &WebviewWindow, mode: &str, width: f64, height: f64) {
    let monitor = win.current_monitor().ok().flatten();
    let (screen_w, screen_h, scale) = monitor
        .map(|m| {
            let size = m.size();
            (
                f64::from(size.width),
                f64::from(size.height),
                m.scale_factor(),
            )
        })
        .unwrap_or((1920.0, 1080.0, 1.0));

    let logical_screen_w = screen_w / scale;
    let logical_screen_h = screen_h / scale;

    match mode {
        "free" => {
            let orb_w = if width > 0.0 { width } else { 220.0 };
            let orb_h = if height > 0.0 { height } else { 124.0 };
            let _ = win.set_size(LogicalSize::new(orb_w, orb_h));
            let _ = win.set_position(LogicalPosition::new(
                (logical_screen_w - orb_w - 24.0).max(16.0),
                (logical_screen_h - orb_h - 68.0).max(16.0),
            ));
            let _ = win.show();
        }
        "hotkey_only" => {
            let _ = win.hide();
        }
        _ => {
            // Default `top_island`: fixed transparent canvas so CSS spring morphs never flicker OS window size.
            let canvas_w = 360.0;
            let canvas_h = 124.0;
            let _ = win.set_size(LogicalSize::new(canvas_w, canvas_h));
            let _ = win.set_position(LogicalPosition::new(
                ((logical_screen_w - canvas_w) / 2.0).max(0.0),
                4.0,
            ));
            let _ = win.show();
        }
    }
}

fn toggle_widget_visibility(app: &AppHandle) {
    let state = app.state::<DesktopState>();
    if let Some(win) = app.get_webview_window("widget") {
        let visible = win.is_visible().unwrap_or(false) && !win.is_minimized().unwrap_or(false);
        if visible {
            state.user_wants_visible.store(false, Ordering::SeqCst);
            let _ = win.hide();
        } else {
            state.user_wants_visible.store(true, Ordering::SeqCst);
            state.hidden_by_fullscreen.store(false, Ordering::SeqCst);
            let _ = win.unminimize();
            let _ = win.show();
            let _ = win.set_focus();
        }
    }
}

fn is_valid_widget_pos(win: &WebviewWindow, x: i32, y: i32) -> bool {
    // Windows reports (-32000, -32000) when a window is minimized; ignore off-screen positions.
    if x <= -10_000 || y <= -10_000 {
        return false;
    }
    let Ok(monitors) = win.available_monitors() else {
        return true;
    };
    if monitors.is_empty() {
        return true;
    }
    monitors.iter().any(|m| {
        let mp = m.position();
        let ms = m.size();
        let right = mp.x + i32::try_from(ms.width).unwrap_or(1920);
        let bottom = mp.y + i32::try_from(ms.height).unwrap_or(1080);
        x >= mp.x - 120 && x <= right - 40 && y >= mp.y - 40 && y <= bottom - 40
    })
}

fn ensure_main_panel(app: &AppHandle) -> Result<(), String> {
    if let Some(existing) = app.get_webview_window("main") {
        let _ = existing.show();
        let _ = existing.unminimize();
        let _ = existing.set_focus();
        return Ok(());
    }

    WebviewWindowBuilder::new(
        app,
        "main",
        WebviewUrl::App("index.html?window=main".into()),
    )
    .title("Koma")
    .decorations(false)
    .shadow(true)
    .inner_size(1140.0, 760.0)
    .min_inner_size(840.0, 580.0)
    .center()
    .build()
    .map_err(|e| format!("create main panel failed: {e}"))?;
    Ok(())
}

#[tauri::command]
fn get_app_snapshot(
    state: State<'_, DesktopState>,
    date: Option<String>,
) -> Result<AppSnapshotDto, String> {
    let target_date = parse_snapshot_date(date.as_deref())?;
    snapshot_for_date(&state, target_date)
}

#[tauri::command]
fn export_day_ledger(
    state: State<'_, DesktopState>,
    date: Option<String>,
    format: String,
) -> Result<String, String> {
    let target_date = parse_snapshot_date(date.as_deref())?;
    let snapshot = snapshot_for_date(&state, target_date)?;
    export::export_snapshot(&snapshot, &format)
}

#[tauri::command]
fn add_todo(
    app: AppHandle,
    state: State<'_, DesktopState>,
    title: String,
    plan_id: Option<String>,
) -> Result<AppSnapshotDto, String> {
    {
        let storage = state.lock_storage()?;
        let (utc_ms, _) = now_utc_and_mono();
        let date_iso = Local::now().date_naive().format("%Y-%m-%d").to_string();
        let row = TodoRow {
            id: format!("todo_{}", utc_ms.as_i64()),
            title: title.trim().to_string(),
            due_date: Some(date_iso),
            plan_id,
            completed: false,
        };
        storage
            .upsert_todo(&row)
            .map_err(|e| format!("upsert todo: {e}"))?;
    }
    emit_ledger_updated(&app);
    build_snapshot(&state)
}

#[tauri::command]
fn toggle_todo(
    app: AppHandle,
    state: State<'_, DesktopState>,
    todo_id: String,
) -> Result<AppSnapshotDto, String> {
    {
        let storage = state.lock_storage()?;
        storage
            .toggle_todo(&todo_id)
            .map_err(|e| format!("toggle todo: {e}"))?;
    }
    emit_ledger_updated(&app);
    build_snapshot(&state)
}

#[tauri::command]
fn add_plan(
    app: AppHandle,
    state: State<'_, DesktopState>,
    input: AddPlanInput,
) -> Result<AppSnapshotDto, String> {
    {
        let storage = state.lock_storage()?;
        let (utc_ms, _) = now_utc_and_mono();
        let plan = Plan {
            id: format!("plan_{}", utc_ms.as_i64()),
            name: input.name.trim().to_string(),
            description: input.description.trim().to_string(),
            keywords: input.keywords,
            repos: input.repos,
            domains: input.domains,
            archived: false,
            daily_target_ms: input.daily_target_ms,
        };
        storage
            .upsert_plan(&plan)
            .map_err(|e| format!("upsert plan: {e}"))?;
    }
    emit_ledger_updated(&app);
    build_snapshot(&state)
}

#[tauri::command]
fn update_plan(
    app: AppHandle,
    state: State<'_, DesktopState>,
    input: UpdatePlanInput,
) -> Result<AppSnapshotDto, String> {
    let id = input.id.trim().to_string();
    let name = input.name.trim().to_string();
    if id.is_empty() || name.is_empty() {
        return Err("Plan id and name must not be empty".into());
    }
    {
        let storage = state.lock_storage()?;
        let plan = Plan {
            id,
            name,
            description: input.description.trim().to_string(),
            keywords: input.keywords,
            repos: input.repos,
            domains: input.domains,
            archived: false,
            daily_target_ms: input.daily_target_ms,
        };
        storage
            .upsert_plan(&plan)
            .map_err(|e| format!("upsert plan: {e}"))?;
    }
    emit_ledger_updated(&app);
    build_snapshot(&state)
}

#[tauri::command]
fn delete_plan(
    app: AppHandle,
    state: State<'_, DesktopState>,
    plan_id: String,
) -> Result<AppSnapshotDto, String> {
    {
        let mut storage = state.lock_storage()?;
        storage
            .delete_plan(&plan_id)
            .map_err(|e| format!("delete plan: {e}"))?;
    }
    emit_ledger_updated(&app);
    build_snapshot(&state)
}

#[tauri::command]
fn submit_correction(
    app: AppHandle,
    state: State<'_, DesktopState>,
    block_key: Option<String>,
    block_keys: Option<Vec<String>>,
    plan_id: String,
) -> Result<AppSnapshotDto, String> {
    let mut keys = block_keys.unwrap_or_default();
    keys.extend(block_key);
    keys.sort();
    keys.dedup();
    if keys.is_empty() {
        return Err("No blocks selected".into());
    }
    {
        let mut storage = state.lock_storage()?;
        let (utc_ms, _) = now_utc_and_mono();
        storage
            .correct_blocks(&keys, &plan_id, utc_ms)
            .map_err(|e| e.to_string())?;
    }
    emit_ledger_updated(&app);
    build_snapshot(&state)
}

#[tauri::command]
fn delete_block(
    app: AppHandle,
    state: State<'_, DesktopState>,
    block_key: String,
    start_utc_ms: i64,
    end_utc_ms: i64,
) -> Result<AppSnapshotDto, String> {
    if end_utc_ms <= start_utc_ms {
        return Err("Invalid block time range".into());
    }
    {
        let mut storage = state.lock_storage()?;
        storage
            .delete_block_range(
                UtcMs::new(start_utc_ms),
                UtcMs::new(end_utc_ms),
                Some(&block_key),
            )
            .map_err(|e| format!("delete block: {e}"))?;
    }
    emit_ledger_updated(&app);
    build_snapshot(&state)
}

#[tauri::command]
fn blacklist_rule_cache(
    app: AppHandle,
    state: State<'_, DesktopState>,
    feature_key: String,
) -> Result<AppSnapshotDto, String> {
    {
        let storage = state.lock_storage()?;
        storage
            .blacklist_rule_cache_key(&feature_key)
            .map_err(|e| format!("blacklist rule cache: {e}"))?;
    }
    emit_ledger_updated(&app);
    build_snapshot(&state)
}

#[tauri::command]
fn save_privacy_settings(
    app: AppHandle,
    state: State<'_, DesktopState>,
    partial: PrivacySettingsPatch,
) -> Result<AppSnapshotDto, String> {
    update_privacy_settings(&state, partial)?;
    emit_ledger_updated(&app);
    build_snapshot(&state)
}

fn update_privacy_settings(
    state: &DesktopState,
    partial: PrivacySettingsPatch,
) -> Result<(), String> {
    let startup_toggle = partial.launch_at_startup;
    let retention_to_purge = {
        let mut saved = state
            .settings
            .lock()
            .map_err(|_| "settings lock unavailable")?;
        let mut guard = saved.clone();
        let retention_changed = partial.retention_days.is_some();
        guard.apply_patch(partial);
        refresh_api_key_hints(state.settings_dir(), &mut guard);
        save_settings_file(&state.settings_path, &guard)?;
        let new_retention = guard.retention_days;
        *saved = guard;
        if retention_changed && new_retention > 0 {
            Some(new_retention)
        } else {
            None
        }
    };
    #[cfg(not(test))]
    if let Some(enabled) = startup_toggle {
        settings::sync_launch_at_startup(enabled)?;
    }
    #[cfg(test)]
    let _ = startup_toggle;
    state.publish_effective_blacklist(now_utc_and_mono().0.as_i64());
    if let Some(retention_days) = retention_to_purge {
        materialize_and_purge_for_date(
            &state.db_path,
            &state.rules,
            retention_days,
            Local::now().date_naive(),
        )?;
    }
    Ok(())
}

fn update_model_api_key(state: &DesktopState, kind: &str, api_key: &str) -> Result<(), String> {
    let (has_key, hint) = save_dpapi_api_key(state.settings_dir(), kind, api_key)?;
    let mut saved = state
        .settings
        .lock()
        .map_err(|_| "settings lock unavailable")?;
    match kind {
        "text" => {
            saved.has_text_api_key = has_key;
            saved.text_api_key_hint = hint;
        }
        "vision" => {
            saved.has_vision_api_key = has_key;
            saved.vision_api_key_hint = hint;
        }
        "cloud_sync" => {
            saved.has_cloud_sync_token = has_key;
            saved.cloud_sync_token_hint = hint;
        }
        _ => return Err(format!("unsupported api key kind: {kind}")),
    }
    Ok(())
}

#[tauri::command]
fn save_model_api_key(
    app: AppHandle,
    state: State<'_, DesktopState>,
    kind: String,
    api_key: String,
) -> Result<AppSnapshotDto, String> {
    update_model_api_key(&state, &kind, &api_key)?;
    emit_ledger_updated(&app);
    build_snapshot(&state)
}

#[tauri::command]
fn open_data_folder(state: State<'_, DesktopState>) -> Result<(), String> {
    let dir = state
        .db_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| "data folder unavailable".to_string())?;
    std::fs::create_dir_all(dir).map_err(|e| format!("create data folder: {e}"))?;
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .arg(dir)
            .spawn()
            .map_err(|e| format!("open data folder: {e}"))?;
    }
    Ok(())
}

#[tauri::command]
fn purge_history_details_now(
    app: AppHandle,
    state: State<'_, DesktopState>,
) -> Result<AppSnapshotDto, String> {
    let today_midnight = ledger_days::midnight(Local::now().date_naive())?;
    materialize_and_purge_at_cutoff(&state.db_path, &state.rules, 1, today_midnight)?;
    emit_ledger_updated(&app);
    build_snapshot(&state)
}

#[tauri::command]
async fn run_ai_classify_now(
    app: AppHandle,
    state: State<'_, DesktopState>,
    date: Option<String>,
) -> Result<AppSnapshotDto, String> {
    let target_date = parse_snapshot_date(date.as_deref())?;
    let _classified = ai_worker::classify_blocks_for_date(&state, target_date).await?;
    emit_ledger_updated(&app);
    snapshot_for_date(&state, target_date)
}

#[tauri::command]
async fn trigger_cloud_sync_now(
    state: State<'_, DesktopState>,
) -> Result<cloud_sync::CloudSyncResultDto, String> {
    cloud_sync::trigger_cloud_sync_now_inner(&state).await
}

#[tauri::command]
async fn fetch_cloud_monitor_bundle(
    state: State<'_, DesktopState>,
    date: Option<String>,
) -> Result<serde_json::Value, String> {
    cloud_sync::fetch_cloud_monitor_bundle_inner(&state, date).await
}

#[tauri::command]
fn set_darkroom_timer(
    app: AppHandle,
    state: State<'_, DesktopState>,
    minutes: u32,
) -> Result<u64, String> {
    let now_utc = now_utc_and_mono().0.as_i64();
    let rem = state.set_darkroom_minutes(minutes, now_utc);
    emit_ledger_updated(&app);
    Ok(rem)
}

#[tauri::command]
async fn open_main_panel(app: AppHandle) -> Result<(), String> {
    // Must be `async fn`: creating a WebView2 window inside a synchronous command deadlocks on Windows.
    ensure_main_panel(&app)
}

#[tauri::command]
fn set_widget_dock_mode(
    app: AppHandle,
    state: State<'_, DesktopState>,
    mode: String,
    width: f64,
    height: f64,
) -> Result<(), String> {
    if let Ok(mut g) = state.dock_mode.lock() {
        *g = mode.clone();
    }
    state
        .user_wants_visible
        .store(mode != "hotkey_only", Ordering::SeqCst);
    if let Some(win) = app.get_webview_window("widget") {
        position_widget_for_mode(&win, &mode, width, height);
    }
    Ok(())
}

#[tauri::command]
fn set_widget_always_on_top(app: AppHandle, enabled: bool) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("widget") {
        let _ = win.set_always_on_top(enabled);
    }
    Ok(())
}

#[tauri::command]
fn resize_widget_window(
    app: AppHandle,
    width: f64,
    height: f64,
    anchor_right: bool,
) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("widget") {
        let _ = win.set_size(LogicalSize::new(width, height));
        if anchor_right {
            if let Ok(Some(monitor)) = win.current_monitor() {
                let scale = monitor.scale_factor();
                let screen_w = f64::from(monitor.size().width) / scale;
                let cur_y = win
                    .outer_position()
                    .map(|p| f64::from(p.y))
                    .unwrap_or(180.0);
                let _ = win.set_position(PhysicalPosition::new(
                    ((screen_w - width).max(0.0) * scale) as i32,
                    cur_y as i32,
                ));
            }
        }
    }
    Ok(())
}

#[tauri::command]
fn sync_widget_skin(
    app: AppHandle,
    state: State<'_, DesktopState>,
    _skin: String,
    width: f64,
    height: f64,
) -> Result<(), String> {
    let mode = state
        .dock_mode
        .lock()
        .map(|g| g.clone())
        .unwrap_or_else(|_| "free".to_string());
    if mode == "free" {
        if let Some(win) = app.get_webview_window("widget") {
            let _ = win.set_size(LogicalSize::new(width, height));
        }
    }
    Ok(())
}

#[tauri::command]
async fn start_widget_drag(app: AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("widget") {
        let _ = win.start_dragging();
    }
    Ok(())
}

#[tauri::command]
async fn start_main_drag(app: AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.start_dragging();
    }
    Ok(())
}

#[tauri::command]
async fn minimize_main_panel(app: AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.minimize();
    }
    Ok(())
}

#[tauri::command]
async fn toggle_maximize_main_panel(app: AppHandle) -> Result<bool, String> {
    if let Some(win) = app.get_webview_window("main") {
        let is_max = win.is_maximized().unwrap_or(false);
        if is_max {
            let _ = win.unmaximize();
            return Ok(false);
        }
        let _ = win.maximize();
        return Ok(true);
    }
    Ok(false)
}

#[tauri::command]
async fn hide_main_panel(app: AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.hide();
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize)]
struct UpdateInfoDto {
    available: bool,
    current_version: String,
    version: Option<String>,
    body: Option<String>,
    date: Option<String>,
}

#[tauri::command]
fn get_app_version(app: AppHandle) -> String {
    app.package_info().version.to_string()
}

#[tauri::command]
async fn check_for_update(app: AppHandle) -> Result<UpdateInfoDto, String> {
    let current_version = app.package_info().version.to_string();
    let updater = app
        .updater()
        .map_err(|e| format!("初始化更新器失败: {e}"))?;
    let update = updater
        .check()
        .await
        .map_err(|e| format!("检查更新失败: {e}"))?;

    match update {
        Some(u) => Ok(UpdateInfoDto {
            available: true,
            current_version,
            version: Some(u.version.clone()),
            body: u.body.clone(),
            date: u.date.map(|d| d.to_string()),
        }),
        None => Ok(UpdateInfoDto {
            available: false,
            current_version,
            version: None,
            body: None,
            date: None,
        }),
    }
}

#[tauri::command]
async fn install_update(app: AppHandle) -> Result<bool, String> {
    let updater = app
        .updater()
        .map_err(|e| format!("初始化更新器失败: {e}"))?;
    let Some(update) = updater
        .check()
        .await
        .map_err(|e| format!("检查更新失败: {e}"))?
    else {
        return Ok(false);
    };

    update
        .download_and_install(|_chunk, _total| {}, || {})
        .await
        .map_err(|e| format!("下载或安装更新失败: {e}"))?;

    app.restart();
}

fn spawn_background_collector(
    db_path: PathBuf,
    rules: RulesConfig,
    blacklist: tokio::sync::watch::Receiver<BlacklistSettings>,
    live_state_tx: tokio::sync::watch::Sender<Option<LiveActivityState>>,
) {
    std::thread::spawn(move || {
        let rt = match tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
        {
            Ok(rt) => rt,
            Err(err) => {
                warn!(%err, "failed to create background collector runtime");
                return;
            }
        };

        rt.block_on(async move {
            let storage = match Storage::open(&db_path) {
                Ok(s) => s,
                Err(err) => {
                    warn!(%err, "failed to open SQLite for collector");
                    return;
                }
            };
            let (tx, rx) = mpsc::channel::<SystemSignal>(256);
            let _collector = match WinCollector::start(tx.clone()) {
                Ok(c) => c,
                Err(err) => {
                    warn!(%err, "failed to start WinCollector");
                    return;
                }
            };

            let bridge = match browser_pairing_token() {
                Ok(token) => {
                    dg_runtime::start_ext_server(18765, token, tx.clone(), now_utc_and_mono).await
                }
                Err(err) => Err(err),
            };
            if let Err(err) = &bridge {
                warn!(%err, "browser bridge unavailable, continuing Windows collection");
            }
            let engine = CoreEngine::new(rules);
            let probe = Arc::new(DesktopIdleProbe(WinIdleProbe::new()));
            let runtime = Runtime::with_idle_probe(engine, storage, probe, tx)
                .with_blacklist_updates(blacklist)
                .with_live_state_sender(live_state_tx);
            if let Err(err) = runtime.run(rx).await {
                warn!(%err, "DriftGuard runtime actor exited with error");
            }
        });
    });
}

fn spawn_fullscreen_watcher(
    app: AppHandle,
    user_wants_visible: Arc<AtomicBool>,
    hidden_by_fullscreen: Arc<AtomicBool>,
) {
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(2));
        let st = app.state::<DesktopState>();
        let now_utc = now_utc_and_mono().0.as_i64();
        let until = st.darkroom_until_utc_ms.load(Ordering::SeqCst);
        if until > 0 && now_utc >= until {
            st.set_darkroom_minutes(0, now_utc);
        }
        let fullscreen = is_fullscreen_app_active();
        if let Some(win) = app.get_webview_window("widget") {
            if fullscreen && user_wants_visible.load(Ordering::SeqCst) {
                if !hidden_by_fullscreen.swap(true, Ordering::SeqCst) {
                    let _ = win.hide();
                }
            } else if !fullscreen
                && hidden_by_fullscreen.swap(false, Ordering::SeqCst)
                && user_wants_visible.load(Ordering::SeqCst)
            {
                let _ = win.show();
            }
        }
    });
}

/// Entry point called from `main.rs`.
pub fn run() {
    let _ = tracing_subscriber::fmt().with_env_filter("info").try_init();

    // Single-instance guard: if Koma is already running, ask it to show/focus main window and exit.
    let single_instance_listener = match TcpListener::bind("127.0.0.1:18766") {
        Ok(listener) => Some(listener),
        Err(_) => {
            let _ = TcpStream::connect_timeout(
                &"127.0.0.1:18766".parse().expect("valid loopback addr"),
                Duration::from_millis(400),
            );
            return;
        }
    };

    let dir = data_dir();
    let db_path = dir.join("driftguard.db");
    let settings_path = dir.join("settings.json");
    let pos_path = dir.join("widget_pos.json");
    let rules = RulesConfig::from_toml_str(DEFAULT_RULES_TOML).unwrap_or_default();
    let settings = load_settings_file(&settings_path);

    let user_wants_visible = Arc::new(AtomicBool::new(true));
    let hidden_by_fullscreen = Arc::new(AtomicBool::new(false));

    let mut collector_rules = rules.clone();
    collector_rules.blacklist = settings.blacklist();
    let (blacklist, updates) = tokio::sync::watch::channel(collector_rules.blacklist.clone());
    let (live_state_tx, live_state_rx) =
        tokio::sync::watch::channel::<Option<LiveActivityState>>(None);
    spawn_background_collector(db_path.clone(), collector_rules, updates, live_state_tx);

    let storage = match Storage::open(&db_path) {
        Ok(s) => s,
        Err(err) => {
            warn!(%err, "failed to open persistent SQLite connection");
            return;
        }
    };

    let state = DesktopState {
        blacklist,
        live_state: live_state_rx,
        history: Mutex::default(),
        storage: Mutex::new(storage),
        db_path,
        settings_path,
        pos_path: pos_path.clone(),
        rules,
        settings: Mutex::new(settings),
        darkroom_until_utc_ms: Arc::new(AtomicI64::new(0)),
        user_wants_visible: Arc::clone(&user_wants_visible),
        hidden_by_fullscreen: Arc::clone(&hidden_by_fullscreen),
        dock_mode: Mutex::new("top_island".to_string()),
    };

    let res = tauri::Builder::default()
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(state)
        .setup(move |app| {
            let handle = app.handle().clone();

            if let Some(win) = app.get_webview_window("main") {
                let _ = win.show();
                let _ = win.unminimize();
                let _ = win.set_focus();
                let close_win = win.clone();
                win.on_window_event(move |event| {
                    if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                        api.prevent_close();
                        let _ = close_win.hide();
                    }
                });
            }

            if let Some(listener) = single_instance_listener {
                let wake_handle = handle.clone();
                std::thread::spawn(move || {
                    for stream in listener.incoming().flatten() {
                        drop(stream);
                        let h = wake_handle.clone();
                        let _ = wake_handle.run_on_main_thread(move || {
                            let _ = ensure_main_panel(&h);
                        });
                    }
                });
            }

            // Build system tray menu
            let i_main = MenuItem::with_id(app, "open_main", "打开主面板", true, None::<&str>)?;
            let i_darkroom =
                MenuItem::with_id(app, "darkroom_15m", "仅计时 15 分钟", true, None::<&str>)?;
            let i_quit = MenuItem::with_id(app, "quit", "退出 Koma", true, None::<&str>)?;

            let menu = Menu::with_items(app, &[&i_main, &i_darkroom, &i_quit])?;

            let mut tray_builder = TrayIconBuilder::new()
                .menu(&menu)
                .tooltip("Koma — 每一帧专注，连成一天。")
                .on_menu_event(|app_handle, event| match event.id.as_ref() {
                    "open_main" => {
                        let handle = app_handle.clone();
                        tauri::async_runtime::spawn(async move {
                            if let Err(err) = ensure_main_panel(&handle) {
                                warn!(%err, "failed to open main panel from tray");
                            }
                        });
                    }
                    "darkroom_15m" => {
                        let st = app_handle.state::<DesktopState>();
                        let now_utc = now_utc_and_mono().0.as_i64();
                        if st.darkroom_remaining_ms(now_utc) > 0 {
                            st.set_darkroom_minutes(0, now_utc);
                        } else {
                            st.set_darkroom_minutes(15, now_utc);
                        }
                    }
                    "quit" => app_handle.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        if let Err(err) = ensure_main_panel(tray.app_handle()) {
                            warn!(%err, "failed to open main panel from tray click");
                        }
                    }
                });

            if let Some(icon) = app.default_window_icon().cloned() {
                tray_builder = tray_builder.icon(icon);
            }
            let _tray = tray_builder.build(app)?;

            // Materialize expired history into daily_plan_totals before purging raw/title details.
            let purge_handle = handle.clone();
            std::thread::spawn(move || {
                let st = purge_handle.state::<DesktopState>();
                let retention_days = st.current_settings().retention_days;
                if retention_days > 0 {
                    if let Err(err) = materialize_and_purge_for_date(
                        &st.db_path,
                        &st.rules,
                        retention_days,
                        Local::now().date_naive(),
                    ) {
                        warn!(%err, "failed to materialize and purge expired details on startup");
                    }
                }
            });

            // Non-blocking background cloud heartbeat & activity sync (no-op unless enabled).
            cloud_sync::spawn_cloud_sync_worker(handle.clone());

            // Auto-hide widget during exclusive fullscreen apps/games/presentations
            spawn_fullscreen_watcher(
                handle,
                Arc::clone(&user_wants_visible),
                Arc::clone(&hidden_by_fullscreen),
            );

            info!("DriftGuard desktop app initialized");
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_app_snapshot,
            export_day_ledger,
            add_todo,
            toggle_todo,
            add_plan,
            update_plan,
            delete_plan,
            submit_correction,
            delete_block,
            blacklist_rule_cache,
            save_privacy_settings,
            save_model_api_key,
            open_data_folder,
            purge_history_details_now,
            run_ai_classify_now,
            trigger_cloud_sync_now,
            fetch_cloud_monitor_bundle,
            set_darkroom_timer,
            open_main_panel,
            set_widget_dock_mode,
            set_widget_always_on_top,
            resize_widget_window,
            sync_widget_skin,
            start_widget_drag,
            start_main_drag,
            minimize_main_panel,
            toggle_maximize_main_panel,
            hide_main_panel,
            get_app_version,
            check_for_update,
            install_update,
        ])
        .run(tauri::generate_context!());

    if let Err(err) = res {
        warn!(%err, "DriftGuard desktop exited with error");
    }
}

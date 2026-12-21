#[path = "browser_sync.rs"]
mod browser_sync;
use crate::ledger_days;
use crate::settings::{load_dpapi_api_key, PrivacySettingsDto};
use crate::DesktopState;
use chrono::Local;
use dg_core::{Plan, Segment, Todo, UtcMs};
use dg_win::{now_utc_and_mono, read_battery_status};
use serde::Serialize;
use std::collections::HashMap;
use std::sync::OnceLock;
use std::time::Duration;
use tauri::{AppHandle, Manager};
use tracing::{debug, warn};

const HEARTBEAT_INTERVAL_SECS: u64 = 60;
const ACTIVITY_SYNC_EVERY_N_TICKS: u32 = 3; // every 180s
const MAX_SEGMENTS_PER_BATCH: usize = 200;
const MIN_CLOUD_SEGMENT_MS: i64 = 2_000;
const INCREMENTAL_OVERLAP_MS: i64 = 5 * 60_000;
const CLOUD_HTTP_TIMEOUT_SECS: u64 = 20;
const CLOUD_HTTP_CONNECT_TIMEOUT_SECS: u64 = 10;
const CLOUD_HTTP_POOL_IDLE_SECS: u64 = 90;

static CLOUD_HTTP_CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();

/// Return a shared HTTP client so system proxy detection, TLS sessions, and HTTP/2 connections are reused.
fn cloud_http_client() -> Result<&'static reqwest::Client, String> {
    CLOUD_HTTP_CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .timeout(Duration::from_secs(CLOUD_HTTP_TIMEOUT_SECS))
                .connect_timeout(Duration::from_secs(CLOUD_HTTP_CONNECT_TIMEOUT_SECS))
                .pool_idle_timeout(Duration::from_secs(CLOUD_HTTP_POOL_IDLE_SECS))
                .build()
                .map_err(|e| format!("http client init failed: {e}"))
        })
        .as_ref()
        .map_err(Clone::clone)
}

#[derive(Debug, Clone, Serialize)]
pub struct CloudSyncResultDto {
    pub ok: bool,
    pub synced_segments: usize,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
struct CloudHeartbeatPayload<'a> {
    device_id: &'a str,
    name: &'a str,
    platform: &'a str,
    utc_ms: i64,
    battery_pct: Option<u8>,
    is_charging: bool,
    current_app: String,
    current_title: String,
    is_idle: bool,
    status: &'a str,
}

#[derive(Debug, Clone, Serialize)]
struct CloudSegmentPayload {
    start_utc_ms: i64,
    end_utc_ms: i64,
    app_name: String,
    title: String,
    category: String,
    plan_id: String,
    plan_name: String,
    is_idle: bool,
    is_blacklisted: bool,
}

#[derive(Debug, Clone, Serialize)]
struct CloudActivityBatchPayload<'a> {
    device_id: &'a str,
    device_name: &'a str,
    platform: &'a str,
    segments: &'a [CloudSegmentPayload],
}

/// Normalize cloud endpoint URL and reject unsupported schemes.
pub fn normalize_base_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err("请先配置云端服务地址".to_string());
    }
    if !trimmed.starts_with("https://") && !trimmed.starts_with("http://") {
        return Err("云端地址必须以 https:// 或 http:// 开头".to_string());
    }
    Ok(trimmed.to_string())
}

/// Sanitize app name & window title according to blacklist, darkroom mode, and title toggle.
#[must_use]
pub fn sanitize_for_cloud(
    app: &str,
    title: &str,
    is_blacklisted: bool,
    is_darkroom: bool,
    include_titles: bool,
) -> (String, String, bool) {
    if is_blacklisted || is_darkroom {
        return ("私密活动".to_string(), String::new(), true);
    }
    let clean_app = if app.trim().is_empty() {
        "桌面活动".to_string()
    } else {
        app.trim().to_string()
    };
    let clean_title = if include_titles {
        title.trim().to_string()
    } else {
        String::new()
    };
    (clean_app, clean_title, false)
}

fn load_cloud_credentials(
    state: &DesktopState,
) -> Result<(PrivacySettingsDto, String, String), String> {
    let settings = state.current_settings();
    let base_url = normalize_base_url(&settings.cloud_sync_url)?;
    let token = load_dpapi_api_key(state.settings_dir(), "cloud_sync")?
        .filter(|t| !t.trim().is_empty())
        .ok_or_else(|| "请先配置云端写入 Token".to_string())?;
    Ok((settings, base_url, token))
}

fn build_heartbeat_body(
    state: &DesktopState,
    settings: &PrivacySettingsDto,
) -> (String, String, bool, &'static str, i64, Option<u8>, bool) {
    let now_ms = now_utc_and_mono().0.as_i64();
    let in_darkroom = state.darkroom_remaining_ms(now_ms) > 0;
    let live_opt = state.live_state.borrow().clone();
    let battery = read_battery_status();
    let battery_pct = battery.and_then(|b| b.percent);
    let is_charging = battery.is_some_and(|b| b.is_charging);

    match live_opt {
        Some(live) => {
            if live.is_idle {
                (
                    "空闲".to_string(),
                    String::new(),
                    true,
                    "idle",
                    now_ms,
                    battery_pct,
                    is_charging,
                )
            } else {
                let raw_app = live.process_name.as_deref().unwrap_or("桌面活动");
                let raw_title = live.title.as_deref().unwrap_or("");
                let (app, title, _) = sanitize_for_cloud(
                    raw_app,
                    raw_title,
                    live.is_blacklisted,
                    in_darkroom,
                    settings.cloud_include_titles,
                );
                (
                    app,
                    title,
                    false,
                    "online",
                    now_ms,
                    battery_pct,
                    is_charging,
                )
            }
        }
        None => (
            "桌面待机".to_string(),
            String::new(),
            false,
            "online",
            now_ms,
            battery_pct,
            is_charging,
        ),
    }
}

fn collect_today_segments(
    state: &DesktopState,
    settings: &PrivacySettingsDto,
    since_end_ms: Option<i64>,
) -> Result<Vec<CloudSegmentPayload>, String> {
    let today = Local::now().date_naive();
    let now_ms = now_utc_and_mono().0.as_i64();
    let in_darkroom = state.darkroom_remaining_ms(now_ms) > 0;

    let (day, plans, settled_blocks) = {
        let storage = state.lock_storage()?;
        let day_start = ledger_days::midnight(today)?;
        let day_end = ledger_days::midnight(today.succ_opt().ok_or("date overflow")?)?;
        let raw = storage
            .query_segments_between(day_start, day_end)
            .map_err(|e| e.to_string())?;
        let day = ledger_days::split_days(&raw, day_start.0, day_end.0)?
            .remove(&today)
            .unwrap_or_default();
        let plans = storage.list_plans(false).map_err(|e| e.to_string())?;
        let todos_raw = storage.list_todos().map_err(|e| e.to_string())?;
        let cache = storage.load_rule_cache().map_err(|e| e.to_string())?;
        let corrections = storage.list_user_corrections().map_err(|e| e.to_string())?;
        let auto_attributions = storage
            .list_auto_attributions()
            .map_err(|e| e.to_string())?;
        let core_todos: Vec<Todo> = todos_raw
            .into_iter()
            .map(|t| Todo {
                id: t.id,
                title: t.title,
                due_date: t.due_date,
                plan_id: t.plan_id,
                completed: t.completed,
            })
            .collect();
        let inputs = ledger_days::AttributionInputs {
            plans: &plans,
            todos: &core_todos,
            cache: &cache,
            rules: &state.rules,
            corrections: &corrections,
            auto_attributions: &auto_attributions,
        };
        let settled = inputs.settle(&day);
        (day, plans, settled)
    };

    let plan_names: HashMap<&str, &str> = plans
        .iter()
        .map(|p: &Plan| (p.id.as_str(), p.name.as_str()))
        .collect();

    let mut payloads: Vec<CloudSegmentPayload> = day
        .segments
        .iter()
        .filter(|seg: &&Segment| seg.end_utc_ms.0 - seg.start_utc_ms.0 >= MIN_CLOUD_SEGMENT_MS)
        .filter(|seg: &&Segment| match since_end_ms {
            Some(cutoff) if cutoff > 0 => {
                seg.end_utc_ms.0 > cutoff.saturating_sub(INCREMENTAL_OVERLAP_MS)
            }
            _ => true,
        })
        .map(|seg| {
            let block_match = settled_blocks.iter().find(|b| {
                seg.start_utc_ms.0 >= b.block.start_utc_ms.0
                    && seg.end_utc_ms.0 <= b.block.end_utc_ms.0
            });
            let (raw_plan_id, raw_plan_name) = block_match
                .and_then(|b| b.attributions.first())
                .map(|a| {
                    let name = plan_names
                        .get(a.plan_id.as_str())
                        .copied()
                        .unwrap_or(a.plan_id.as_str());
                    (a.plan_id.clone(), name.to_string())
                })
                .unwrap_or_else(|| (String::new(), seg.category.clone()));

            let raw_app = if seg.is_idle {
                "空闲"
            } else {
                seg.process_name.as_deref().unwrap_or("桌面应用")
            };
            let raw_title = seg
                .title
                .as_ref()
                .map(|r| r.expose().as_str())
                .unwrap_or("");
            let (app_name, title, redacted) = sanitize_for_cloud(
                raw_app,
                raw_title,
                seg.is_blacklisted,
                false,
                settings.cloud_include_titles,
            );
            CloudSegmentPayload {
                start_utc_ms: seg.start_utc_ms.0,
                end_utc_ms: seg.end_utc_ms.0,
                app_name,
                title,
                category: seg.category.clone(),
                plan_id: if redacted { String::new() } else { raw_plan_id },
                plan_name: if redacted {
                    "私密活动".to_string()
                } else {
                    raw_plan_name
                },
                is_idle: seg.is_idle,
                is_blacklisted: redacted,
            }
        })
        .collect();

    // Include currently open live segment beyond persisted cutoff so swimlane reflects live activity.
    if let Some(live) = state.live_state.borrow().clone() {
        let last_persisted_end = payloads.last().map(|s| s.end_utc_ms).unwrap_or(0);
        let day_start = ledger_days::midnight(today)?.0;
        let live_start = live.start_utc_ms.0.max(day_start);
        let live_end = UtcMs(live.last_heartbeat_utc_ms.0).0;
        if live_end > live_start && live_end > last_persisted_end {
            let raw_app = if live.is_idle {
                "空闲"
            } else {
                live.process_name.as_deref().unwrap_or("桌面应用")
            };
            let raw_title = live.title.as_deref().unwrap_or("");
            let (app_name, title, redacted) = sanitize_for_cloud(
                raw_app,
                raw_title,
                live.is_blacklisted,
                in_darkroom,
                settings.cloud_include_titles,
            );
            payloads.push(CloudSegmentPayload {
                start_utc_ms: live_start,
                end_utc_ms: live_end,
                app_name,
                title,
                category: live.category,
                plan_id: String::new(),
                plan_name: if redacted {
                    "私密活动".to_string()
                } else {
                    String::new()
                },
                is_idle: live.is_idle,
                is_blacklisted: redacted,
            });
        }
    }

    Ok(payloads)
}

async fn post_heartbeat(
    client: &reqwest::Client,
    state: &DesktopState,
    settings: &PrivacySettingsDto,
    base_url: &str,
    token: &str,
) -> Result<(), String> {
    let (current_app, current_title, is_idle, status, utc_ms, battery_pct, is_charging) =
        build_heartbeat_body(state, settings);
    let payload = CloudHeartbeatPayload {
        device_id: &settings.cloud_device_id,
        name: &settings.cloud_device_name,
        platform: "windows",
        utc_ms,
        battery_pct,
        is_charging,
        current_app,
        current_title,
        is_idle,
        status,
    };
    let resp = client
        .post(format!("{base_url}/api/heartbeat"))
        .bearer_auth(token)
        .json(&payload)
        .send()
        .await
        .map_err(|e| format!("heartbeat request failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("heartbeat HTTP {}", resp.status()));
    }
    Ok(())
}

async fn post_today_activity(
    client: &reqwest::Client,
    state: &DesktopState,
    settings: &PrivacySettingsDto,
    base_url: &str,
    token: &str,
    since_end_ms: Option<i64>,
) -> Result<(usize, Option<i64>), String> {
    let segments = collect_today_segments(state, settings, since_end_ms)?;
    let total = segments.len();
    if total == 0 {
        return Ok((0, since_end_ms));
    }
    let max_end_ms = segments.iter().map(|s| s.end_utc_ms).max();
    for chunk in segments.chunks(MAX_SEGMENTS_PER_BATCH) {
        let payload = CloudActivityBatchPayload {
            device_id: &settings.cloud_device_id,
            device_name: &settings.cloud_device_name,
            platform: "windows",
            segments: chunk,
        };
        let resp = client
            .post(format!("{base_url}/api/activity"))
            .bearer_auth(token)
            .json(&payload)
            .send()
            .await
            .map_err(|e| format!("activity sync failed: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("activity sync HTTP {}", resp.status()));
        }
    }
    browser_sync::upload(client, state, settings, base_url, token, &segments, since_end_ms).await?;
    Ok((total, max_end_ms))
}

/// Immediately sync current heartbeat + today's redacted segments to the configured Worker.
pub async fn trigger_cloud_sync_now_inner(
    state: &DesktopState,
) -> Result<CloudSyncResultDto, String> {
    let (settings, base_url, token) = load_cloud_credentials(state)?;
    let client = cloud_http_client()?;

    post_heartbeat(client, state, &settings, &base_url, &token).await?;
    let (synced_segments, _) =
        post_today_activity(client, state, &settings, &base_url, &token, None).await?;

    Ok(CloudSyncResultDto {
        ok: true,
        synced_segments,
        message: format!("已同步设备心跳与今日 {synced_segments} 条时段记录"),
    })
}

/// Fetch full cross-device overview and day timeline from the configured Worker using DPAPI token.
pub async fn fetch_cloud_monitor_bundle_inner(
    state: &DesktopState,
    date: Option<String>,
) -> Result<serde_json::Value, String> {
    let (_settings, base_url, token) = load_cloud_credentials(state)?;
    let client = cloud_http_client()?;

    let mut overview_req = client
        .get(format!("{base_url}/api/private/overview"))
        .bearer_auth(&token);
    let mut day_req = client
        .get(format!("{base_url}/api/private/day"))
        .bearer_auth(&token);

    if let Some(d) = date.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        overview_req = overview_req.query(&[("date", d)]);
        day_req = day_req.query(&[("date", d)]);
    }

    let (ov_res, day_res) = tokio::try_join!(overview_req.send(), day_req.send())
        .map_err(|e| format!("cloud query failed: {e}"))?;

    if !ov_res.status().is_success() || !day_res.status().is_success() {
        return Err(format!(
            "cloud query HTTP {}/{}",
            ov_res.status(),
            day_res.status()
        ));
    }

    let (overview, day): (serde_json::Value, serde_json::Value) =
        tokio::try_join!(ov_res.json(), day_res.json())
            .map_err(|e| format!("cloud JSON parse failed: {e}"))?;

    Ok(serde_json::json!({
        "source": "live",
        "overview": overview,
        "day": day,
    }))
}

/// Spawn non-blocking background heartbeat & incremental activity sync loop.
pub fn spawn_cloud_sync_worker(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let Ok(client) = cloud_http_client() else {
            return;
        };
        let mut ticker = tokio::time::interval(Duration::from_secs(HEARTBEAT_INTERVAL_SECS));
        let mut tick_count: u32 = 0;
        let mut last_synced_date = Local::now().format("%Y-%m-%d").to_string();
        let mut last_synced_end_ms: i64 = 0;

        loop {
            ticker.tick().await;
            tick_count = tick_count.wrapping_add(1);
            let today_str = Local::now().format("%Y-%m-%d").to_string();
            if today_str != last_synced_date {
                last_synced_date = today_str;
                last_synced_end_ms = 0;
            }
            let st = app.state::<DesktopState>();
            let settings = st.current_settings();
            if !settings.cloud_sync_enabled {
                continue;
            }
            let Ok((settings, base_url, token)) = load_cloud_credentials(&st) else {
                continue;
            };

            if let Err(err) = post_heartbeat(client, &st, &settings, &base_url, &token).await {
                warn!(%err, "cloud heartbeat sync failed");
                continue;
            }
            if tick_count % ACTIVITY_SYNC_EVERY_N_TICKS == 1 {
                let cutoff = if last_synced_end_ms > 0 {
                    Some(last_synced_end_ms)
                } else {
                    None
                };
                match post_today_activity(client, &st, &settings, &base_url, &token, cutoff).await {
                    Ok((count, next_end)) => {
                        if let Some(end_ms) = next_end {
                            last_synced_end_ms = last_synced_end_ms.max(end_ms);
                        }
                        debug!(segments = count, "cloud activity sync completed");
                    }
                    Err(err) => warn!(%err, "cloud activity sync failed"),
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_masks_blacklisted_and_darkroom_and_respects_title_toggle() {
        assert_eq!(
            sanitize_for_cloud("1password.exe", "Bank Vault", true, false, true),
            ("私密活动".to_string(), String::new(), true)
        );
        assert_eq!(
            sanitize_for_cloud("code.exe", "secret.rs", false, true, true),
            ("私密活动".to_string(), String::new(), true)
        );
        assert_eq!(
            sanitize_for_cloud("code.exe", "main.rs", false, false, false),
            ("code.exe".to_string(), String::new(), false)
        );
        assert_eq!(
            sanitize_for_cloud("code.exe", "main.rs", false, false, true),
            ("code.exe".to_string(), "main.rs".to_string(), false)
        );
    }

    #[test]
    fn normalize_url_strips_trailing_slash_and_checks_scheme() {
        assert_eq!(
            normalize_base_url(" https://koma.example.workers.dev/ ").ok(),
            Some("https://koma.example.workers.dev".to_string())
        );
        assert!(normalize_base_url("").is_err());
        assert!(normalize_base_url("ftp://example.com").is_err());
    }
}

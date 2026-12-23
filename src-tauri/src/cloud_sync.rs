#[path = "browser_sync.rs"]
mod browser_sync;
use crate::settings::{atomic_write_file, PrivacySettingsDto};
use crate::{cloud_credentials, time, DesktopState};
use chrono::{Local, TimeZone};
use dg_core::RulesConfig;
use dg_runtime::LiveActivityState;
use dg_storage::Storage;
use dg_win::{now_utc_and_mono, read_battery_status};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::path::Path;
use std::sync::OnceLock;
use std::time::Duration;
use tauri::{AppHandle, Manager};
use tracing::{debug, warn};

const HEARTBEAT_INTERVAL_SECS: u64 = 60;
const ACTIVITY_SYNC_EVERY_N_TICKS: u32 = 3; // every 180s
const MAX_SEGMENTS_PER_BATCH: usize = 200;
const PROGRESS_FILE: &str = "cloud_sync_progress.json";
static SYNC_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
const CLOUD_HTTP_TIMEOUT_SECS: u64 = 20;
const CLOUD_HTTP_CONNECT_TIMEOUT_SECS: u64 = 10;
const CLOUD_HTTP_POOL_IDLE_SECS: u64 = 90;

static CLOUD_HTTP_CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();

/// Return a shared HTTP client so system proxy detection, TLS sessions, and HTTP/2 connections are reused.
fn cloud_http_client() -> Result<&'static reqwest::Client, String> {
    CLOUD_HTTP_CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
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
    let invalid = "云端地址必须使用 HTTPS，只有本机回环地址可使用 HTTP";
    let url = reqwest::Url::parse(trimmed).map_err(|_| invalid)?;
    let host = url.host_str().ok_or(invalid)?;
    let loopback = host == "localhost"
        || host
            .trim_matches(['[', ']'])
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback());
    if !(url.scheme() == "https" || (url.scheme() == "http" && loopback))
        || !trimmed.split_once("://").is_some_and(|(scheme, rest)| {
            scheme.eq_ignore_ascii_case(url.scheme()) && !rest.starts_with('/')
        })
        || trimmed.contains('\\')
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(invalid.into());
    }
    Ok(url.as_str().trim_end_matches('/').to_owned())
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

// Collector slices these fields by UTF-16 length. Bound the serialized size even for
// window titles containing control characters that need JSON escaping.
fn limited(value: &str, mut units: usize) -> &str {
    for (index, ch) in value.char_indices() {
        let Some(left) = units.checked_sub(ch.len_utf16()) else {
            return &value[..index];
        };
        units = left;
    }
    value
}

fn live_snapshot(state: &DesktopState) -> Option<LiveActivityState> {
    if state.collector.is_running() {
        state.live_state.borrow().clone()
    } else {
        None
    }
}

fn build_heartbeat_body(
    state: &DesktopState,
    settings: &PrivacySettingsDto,
    floor: i64,
    rules: &RulesConfig,
) -> (String, String, bool, &'static str, i64, Option<u8>, bool) {
    let now_ms = now_utc_and_mono().0.as_i64();
    let in_darkroom = state.blacklist.borrow().force_all;
    let live_opt = live_snapshot(state).filter(|live| live.start_utc_ms.0 >= floor);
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
                    limited(raw_app, 128),
                    limited(raw_title, 256),
                    live.is_blacklisted || rules.is_blacklisted(Some(raw_app), raw_title),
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

// The SQLite insert id is monotone even across restarts and clock corrections. A live
// interval has no id yet. Remember its acknowledged extent separately so a later
// close extends the same Collector key without skipping any intervening inserts.
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
struct Cursor {
    after_id: i64,
    partial: Option<(i64, i64)>,
}

#[derive(Deserialize, Serialize)]
struct Progress {
    base_url: String,
    device_id: String,
    since_ms: i64,
    floor: i64,
    cursor: Cursor,
}

impl Progress {
    fn open(path: &Path, base: &str, settings: &PrivacySettingsDto) -> Result<Self, String> {
        let since_ms = settings.cloud_sync_since_ms;
        match std::fs::read(path) {
            Ok(bytes) => {
                let saved: Self = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
                if saved.base_url == base
                    && saved.device_id == settings.cloud_device_id
                    && saved.since_ms == since_ms
                    && saved.floor >= since_ms
                {
                    return Ok(saved);
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.to_string()),
        }
        // Pin the legacy upgrade window *before* the first network attempt. A
        // disconnected installation must not move its start forward every day.
        let floor = if since_ms > 0 {
            since_ms
        } else {
            let yesterday = Local::now()
                .date_naive()
                .pred_opt()
                .ok_or("date overflow")?;
            time::midnight(yesterday)?.0
        };
        let progress = Self {
            base_url: base.to_owned(),
            device_id: settings.cloud_device_id.clone(),
            since_ms,
            floor,
            cursor: Cursor::default(),
        };
        progress.save(path)?;
        Ok(progress)
    }

    fn save(&self, path: &Path) -> Result<(), String> {
        atomic_write_file(path, &serde_json::to_vec(self).map_err(|e| e.to_string())?)
    }
}

struct Page {
    segments: Vec<CloudSegmentPayload>,
    next: Cursor,
    day_end: i64,
    browser_from: i64,
}

impl Page {
    fn new(cursor: Cursor, floor: i64) -> Self {
        Self {
            segments: Vec::new(),
            next: cursor,
            day_end: 0,
            browser_from: floor,
        }
    }

    // Keep one local day per request. Collector assigns the whole segment to its
    // start date and upserts by (device_id, start_utc_ms), including live updates.
    fn push(&mut self, id: Option<i64>, mut seg: CloudSegmentPayload) -> Result<bool, String> {
        let start = seg.start_utc_ms;
        let end = seg.end_utc_ms;
        if self.segments.is_empty() {
            let ack = self
                .next
                .partial
                .filter(|&(s, _)| s == start)
                .map_or(start, |(_, e)| e);
            if id.is_none() && end <= ack {
                return Ok(false);
            }
            let date = Local
                .timestamp_millis_opt(ack.min(end - 1))
                .single()
                .ok_or("invalid segment date")?
                .date_naive();
            self.day_end = time::midnight(date.succ_opt().ok_or("date overflow")?)?.0;
            seg.start_utc_ms = start.max(time::midnight(date)?.0);
            self.browser_from = ack.min(end);
        } else if start >= self.day_end
            || self.segments.last().is_some_and(|s| start < s.end_utc_ms)
        {
            return Ok(false);
        }
        seg.end_utc_ms = end.min(self.day_end);
        self.segments.push(seg);
        if let Some(id) = id.filter(|_| end <= self.day_end) {
            self.next = Cursor {
                after_id: id,
                partial: None,
            };
            Ok(self.segments.len() < MAX_SEGMENTS_PER_BATCH)
        } else {
            self.next.partial = Some((start, end.min(self.day_end)));
            Ok(false)
        }
    }
}

impl CloudSegmentPayload {
    fn prepare(mut self, floor: i64, rules: &RulesConfig, titles: bool) -> Self {
        // A title or app captured before a target change belongs to the old
        // target, even if part of its interval extends past the consent boundary.
        let private = self.start_utc_ms < floor
            || self.is_blacklisted
            || rules.is_blacklisted(Some(&self.app_name), &self.title);
        self.start_utc_ms = self.start_utc_ms.max(floor);
        if private {
            self.app_name = "私密活动".into();
            self.title.clear();
            self.category.clear();
            self.is_blacklisted = true;
        } else {
            if self.is_idle {
                self.app_name = "空闲".into();
            } else if self.app_name.trim().is_empty() {
                self.app_name = "桌面活动".into();
            }
            if !titles || self.is_idle {
                self.title.clear();
            }
            self.app_name.truncate(limited(&self.app_name, 128).len());
            self.title.truncate(limited(&self.title, 256).len());
            self.category.truncate(limited(&self.category, 64).len());
        }
        self
    }
}

fn read_page(
    storage: &Storage,
    progress: &Progress,
    high_id: i64,
    rules: &RulesConfig,
    titles: bool,
) -> Result<Page, String> {
    let mut page = Page::new(progress.cursor, progress.floor);
    let tx = storage.read_transaction().map_err(|e| e.to_string())?;
    let mut stmt = tx.prepare(
        "SELECT id, start_utc_ms, end_utc_ms, process_name, title, category, is_idle, is_blacklisted
         FROM segment
         WHERE id > ?1 AND id <= ?2 AND end_utc_ms > ?3 AND end_utc_ms > start_utc_ms
         ORDER BY id LIMIT ?4"
    ).map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(
            [
                progress.cursor.after_id,
                high_id,
                progress.floor,
                MAX_SEGMENTS_PER_BATCH as i64,
            ],
            |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    CloudSegmentPayload {
                        start_utc_ms: row.get(1)?,
                        end_utc_ms: row.get(2)?,
                        app_name: row.get::<_, Option<String>>(3)?.unwrap_or_default(),
                        title: row.get::<_, Option<String>>(4)?.unwrap_or_default(),
                        category: row.get(5)?,
                        is_idle: row.get(6)?,
                        is_blacklisted: row.get(7)?,
                    },
                ))
            },
        )
        .map_err(|e| e.to_string())?;
    for row in rows {
        let (id, seg) = row.map_err(|e| e.to_string())?;
        if !page.push(Some(id), seg.prepare(progress.floor, rules, titles))? {
            break;
        }
    }
    Ok(page)
}

struct Upload<'a> {
    state: &'a DesktopState,
    client: &'a reqwest::Client,
    settings: &'a PrivacySettingsDto,
    base: &'a str,
    token: &'a str,
    rules: RulesConfig,
}

impl Upload<'_> {
    fn check_settings(&self) -> Result<(), String> {
        let current = self
            .state
            .settings
            .lock()
            .map_err(|_| "settings lock unavailable")?;
        if !current.cloud_sync_enabled
            || current.cloud_sync_url != self.settings.cloud_sync_url
            || current.cloud_device_id != self.settings.cloud_device_id
            || current.cloud_sync_since_ms != self.settings.cloud_sync_since_ms
            || current.cloud_key_id != self.settings.cloud_key_id
            || current.cloud_include_titles != self.settings.cloud_include_titles
            || current.blacklist_processes != self.settings.blacklist_processes
            || current.blacklist_keywords != self.settings.blacklist_keywords
        {
            return Err("同步配置已更改，本次同步已停止".into());
        }
        Ok(())
    }

    async fn heartbeat(&self, floor: i64) -> Result<(), String> {
        let (current_app, current_title, is_idle, status, utc_ms, battery_pct, is_charging) =
            build_heartbeat_body(self.state, self.settings, floor, &self.rules);
        if utc_ms < floor {
            return Err("系统时间早于同步起始时间".into());
        }
        let payload = CloudHeartbeatPayload {
            device_id: &self.settings.cloud_device_id,
            name: limited(&self.settings.cloud_device_name, 64),
            platform: "windows",
            utc_ms,
            battery_pct,
            is_charging,
            current_app,
            current_title,
            is_idle,
            status,
        };
        self.check_settings()?;
        let resp = self
            .client
            .post(format!("{}/api/heartbeat", self.base))
            .bearer_auth(self.token)
            .json(&payload)
            .send()
            .await
            .map_err(|e| format!("heartbeat request failed: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("heartbeat HTTP {}", resp.status()));
        }
        Ok(())
    }

    async fn post_page(&self, page: &Page, floor: i64) -> Result<(), String> {
        let payload = CloudActivityBatchPayload {
            device_id: &self.settings.cloud_device_id,
            device_name: limited(&self.settings.cloud_device_name, 64),
            platform: "windows",
            segments: &page.segments,
        };
        self.check_settings()?;
        let resp = self
            .client
            .post(format!("{}/api/activity", self.base))
            .bearer_auth(self.token)
            .json(&payload)
            .send()
            .await
            .map_err(|e| format!("activity sync failed: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("activity sync HTTP {}", resp.status()));
        }
        let ack: ActivityAck = resp
            .json()
            .await
            .map_err(|e| format!("activity ACK: {e}"))?;
        ack.validate(payload.device_id, page.segments.len())?;
        browser_sync::upload(self, page, floor).await
    }

    async fn activity(&self, path: &Path, progress: &mut Progress) -> Result<usize, String> {
        // Runtime persists the previous segment before publishing its successor.
        // Sampling live first prevents a transition from jumping over an insert.
        let live = live_snapshot(self.state);
        let (high_id, persisted_end): (i64, i64) = self.state.lock_storage()?
            .read_transaction().map_err(|e| e.to_string())?
            .query_row("SELECT coalesce(max(id),0), (SELECT coalesce(max(end_utc_ms),0) FROM segment) FROM segment",
                [], |r| Ok((r.get(0)?, r.get(1)?))).map_err(|e| e.to_string())?;
        let mut total = 0;
        while progress.cursor.after_id < high_id && persisted_end > progress.floor {
            let page = read_page(
                &*self.state.lock_storage()?,
                progress,
                high_id,
                &self.rules,
                self.settings.cloud_include_titles,
            )?;
            if page.segments.is_empty() {
                break;
            }
            self.post_page(&page, progress.floor).await?;
            progress.cursor = page.next;
            progress.save(path)?;
            total += page.segments.len();
        }
        if let Some(live) = live {
            let end = live.last_heartbeat_utc_ms.0;
            if end > persisted_end.max(progress.floor).max(live.start_utc_ms.0) {
                let start = live.start_utc_ms.0.max(persisted_end).max(progress.floor);
                let mut seg = CloudSegmentPayload {
                    start_utc_ms: live.start_utc_ms.0,
                    end_utc_ms: end,
                    app_name: live.process_name.unwrap_or_default(),
                    title: live.title.unwrap_or_default(),
                    category: live.category,
                    is_idle: live.is_idle,
                    is_blacklisted: live.is_blacklisted || self.state.blacklist.borrow().force_all,
                }
                .prepare(
                    progress.floor,
                    &self.rules,
                    self.settings.cloud_include_titles,
                );
                loop {
                    let mut page = Page::new(progress.cursor, progress.floor);
                    seg.start_utc_ms = start;
                    seg.end_utc_ms = end;
                    page.push(None, seg)?;
                    if page.segments.is_empty() {
                        break;
                    }
                    self.post_page(&page, progress.floor).await?;
                    progress.cursor = page.next;
                    progress.save(path)?;
                    total += 1;
                    if page.day_end >= end {
                        break;
                    }
                    seg = page.segments.pop().ok_or("missing live segment")?;
                }
            }
        }
        Ok(total)
    }
}

#[derive(Deserialize)]
struct ActivityAck {
    ok: bool,
    device_id: String,
    segments: usize,
}

impl ActivityAck {
    fn validate(&self, device_id: &str, count: usize) -> Result<(), String> {
        if !self.ok || self.device_id != device_id || self.segments != count {
            return Err("云端未确认全部时段记录".into());
        }
        Ok(())
    }
}

async fn sync(state: &DesktopState, activity: bool) -> Result<usize, String> {
    let _guard = SYNC_LOCK.lock().await;
    let (settings, base, token) =
        cloud_credentials(state).map(|(settings, base, token)| (settings.clone(), base, token))?;
    let device_id = &settings.cloud_device_id;
    if device_id.is_empty() || device_id.trim() != device_id || limited(device_id, 64) != device_id
    {
        return Err("设备 ID 需为 1 至 64 个字符且首尾无空格".into());
    }
    let path = state.settings_dir().join(PROGRESS_FILE);
    let mut progress = Progress::open(&path, &base, &settings)?;
    let mut rules = state.rules.clone();
    rules.blacklist = settings.blacklist();
    let upload = Upload {
        state,
        client: cloud_http_client()?,
        settings: &settings,
        base: &base,
        token: &token,
        rules,
    };
    upload.heartbeat(progress.floor).await?;
    if activity {
        upload.activity(&path, &mut progress).await
    } else {
        Ok(0)
    }
}

/// Immediately send a heartbeat and drain pending activity up to this snapshot.
pub async fn trigger_cloud_sync_now_inner(
    state: &DesktopState,
) -> Result<CloudSyncResultDto, String> {
    let synced_segments = sync(state, true).await?;
    Ok(CloudSyncResultDto {
        ok: true,
        synced_segments,
        message: format!("已同步设备心跳与 {synced_segments} 条时段记录"),
    })
}

#[derive(Deserialize)]
struct LegacyOverview {
    date: String,
    stats: serde_json::Map<String, serde_json::Value>,
}

impl LegacyOverview {
    fn merge(
        self,
        mut day: serde_json::Map<String, serde_json::Value>,
    ) -> Result<serde_json::Value, String> {
        if day.get("date").and_then(serde_json::Value::as_str) != Some(self.date.as_str()) {
            return Err("cloud overview and day dates differ".into());
        }
        day.remove("hourly_activities");
        day.remove("recent_activities");
        day.insert("stats".into(), serde_json::Value::Object(self.stats));
        Ok(serde_json::Value::Object(day))
    }
}

async fn cloud_json<T: DeserializeOwned>(response: reqwest::Response) -> Result<T, String> {
    if !response.status().is_success() {
        return Err(format!("cloud query HTTP {}", response.status()));
    }
    response
        .json()
        .await
        .map_err(|e| format!("cloud JSON parse failed: {e}"))
}

/// Read a private journal, falling back only for servers without the combined endpoint.
pub async fn fetch_cloud_monitor_bundle_inner(
    state: &DesktopState,
    date: Option<String>,
) -> Result<serde_json::Value, String> {
    let (base_url, token) =
        cloud_credentials(state).map(|(_settings, base, token)| (base, token))?;
    let client = cloud_http_client()?;
    let date = date.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let get = |path: &str, date: Option<&str>| {
        let mut req = client
            .get(format!("{base_url}/api/private/{path}"))
            .bearer_auth(&token);
        if let Some(date) = date {
            req = req.query(&[("date", date)]);
        }
        async move {
            req.send()
                .await
                .map_err(|e| format!("cloud query failed: {e}"))
        }
    };
    let response = get("journal", date).await?;
    if !matches!(
        response.status(),
        reqwest::StatusCode::NOT_FOUND | reqwest::StatusCode::METHOD_NOT_ALLOWED
    ) {
        return cloud_json(response).await;
    }
    drop(response);

    // Anchor an omitted date to the server's day even if midnight falls between requests.
    let overview: LegacyOverview = cloud_json(get("overview", date).await?).await?;
    if overview.date.is_empty() || date.is_some_and(|d| d != overview.date) {
        return Err("cloud overview date does not match request".into());
    }
    let day = cloud_json(get("day", Some(&overview.date)).await?).await?;
    overview.merge(day)
}

/// Spawn non-blocking background heartbeat & incremental activity sync loop.
pub fn spawn_cloud_sync_worker(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut ticker = tokio::time::interval(Duration::from_secs(HEARTBEAT_INTERVAL_SECS));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut tick_count: u32 = 0;
        loop {
            ticker.tick().await;
            let state = app.state::<DesktopState>();
            if !state.current_settings().cloud_sync_enabled {
                continue;
            }
            let activity = tick_count % ACTIVITY_SYNC_EVERY_N_TICKS == 0;
            tick_count = tick_count.wrapping_add(1);
            match sync(&state, activity).await {
                Ok(count) => debug!(segments = count, "cloud sync completed"),
                Err(err) => warn!(%err, "cloud sync failed"),
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_journal_keeps_day_details_and_rejects_mixed_dates() -> Result<(), String> {
        use serde_json::json;
        let overview = || {
            serde_json::from_value::<LegacyOverview>(json!({
                "date": "2026-01-14",
                "stats": { "active_ms": 3000, "span_days": 2 },
                "devices": [],
                "recent_activities": [{ "title": "old" }]
            }))
            .map_err(|e| e.to_string())
        };
        let day = |date| {
            serde_json::from_value(json!({
                "date": date,
                "devices": [{ "device_id": "pc" }],
                "swimlanes": [{ "segments": [{ "title": "work" }] }],
                "hourly_activities": [{}]
            }))
            .map_err(|e| e.to_string())
        };
        assert!(overview()?.merge(day("2026-01-15")?).is_err());
        assert_eq!(
            overview()?.merge(day("2026-01-14")?)?,
            json!({
                "date": "2026-01-14",
                "stats": { "active_ms": 3000, "span_days": 2 },
                "devices": [{ "device_id": "pc" }],
                "swimlanes": [{ "segments": [{ "title": "work" }] }]
            })
        );
        Ok(())
    }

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

    #[test]
    fn plaintext_cloud_traffic_is_confined_to_loopback() {
        for base in [
            "http://localhost:8000",
            "http://127.0.0.1",
            "http://[::1]:8080",
        ] {
            assert!(normalize_base_url(base).is_ok());
        }
        for base in [
            "http://example.org",
            "http://localhost.evil.org",
            "http://192.168.1.1",
            "https://token@host",
            "https://host/#token",
            "https://host/?token=1",
            "https:///host",
        ] {
            assert!(normalize_base_url(base).is_err());
        }
    }

    #[test]
    fn partial_or_unrelated_ack_does_not_confirm_a_page() {
        let mut ack = ActivityAck {
            ok: true,
            device_id: "pc".into(),
            segments: 2,
        };
        assert!(ack.validate("pc", 3).is_err());
        assert!(ack.validate("other", 2).is_err());
        ack.ok = false;
        assert!(ack.validate("pc", 2).is_err());
    }

    #[test]
    fn backfill_resumes_at_the_acknowledged_row_across_restart_and_target_changes(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let storage = Storage::open_in_memory()?;
        let day = chrono::NaiveDate::from_ymd_opt(2025, 3, 4).ok_or("invalid date")?;
        let start = time::midnight(day)?.0 + 60_000;
        let settings = PrivacySettingsDto {
            cloud_device_id: "pc".into(),
            cloud_sync_since_ms: start,
            ..Default::default()
        };
        let path = std::env::temp_dir().join(format!(
            "koma-sync-{}-{}.json",
            std::process::id(),
            getrandom::u64().map_err(|e| e.to_string())?
        ));
        let base = "https://first.example";
        let mut progress = Progress::open(&path, base, &settings)?;
        let tx = storage.read_transaction()?;
        for n in -1..=MAX_SEGMENTS_PER_BATCH as i64 {
            let at = start + n;
            tx.execute("INSERT INTO segment(start_utc_ms,end_utc_ms,start_mono_ms,end_mono_ms,process_name,title,category)
                 VALUES(?1,?2,0,1,'reader.exe','secret','work')", [at, at + 1])?;
        }
        tx.commit()?;
        let read = |p: &Progress| read_page(&storage, p, i64::MAX, &RulesConfig::default(), false);
        let first = read(&progress)?;
        assert_eq!(first.segments.len(), MAX_SEGMENTS_PER_BATCH);
        assert_eq!(first.segments[0].start_utc_ms, start);
        assert_eq!(first.segments[0].category, "work");
        assert!(first.segments[0].title.is_empty());
        // A failed browser request leaves the activity page replayable with the same keys.
        let retry = read(&Progress::open(&path, base, &settings)?)?;
        assert_eq!(
            serde_json::to_vec(&first.segments)?,
            serde_json::to_vec(&retry.segments)?
        );
        progress.cursor = first.next;
        progress.save(&path)?;
        let resumed = read(&Progress::open(&path, base, &settings)?)?;
        assert_eq!(resumed.segments.len(), 1);
        assert_eq!(
            resumed.segments[0].start_utc_ms,
            start + MAX_SEGMENTS_PER_BATCH as i64
        );
        let moved = Progress::open(&path, "https://second.example", &settings)?;
        assert_eq!(moved.cursor, Cursor::default());
        let changed = PrivacySettingsDto {
            cloud_sync_since_ms: start + 1000,
            ..settings
        };
        let moved = Progress::open(&path, "https://second.example", &changed)?;
        assert!(read(&moved)?.segments.is_empty());
        std::fs::remove_file(path)?;
        Ok(())
    }

    fn activity(start: i64, end: i64) -> CloudSegmentPayload {
        CloudSegmentPayload {
            start_utc_ms: start,
            end_utc_ms: end,
            app_name: "chrome.exe".into(),
            title: "private title".into(),
            category: "private category".into(),
            is_idle: false,
            is_blacklisted: false,
        }
    }

    #[test]
    fn target_cutover_masks_metadata_for_an_interval_already_in_progress() {
        let seg = activity(100, 300).prepare(200, &RulesConfig::default(), true);
        assert_eq!((seg.start_utc_ms, seg.end_utc_ms), (200, 300));
        assert!(seg.is_blacklisted && seg.title.is_empty() && seg.category.is_empty());
        assert_eq!(seg.app_name, "私密活动");
    }

    #[test]
    fn live_and_final_share_a_key_and_resume_browser_time_at_midnight() -> Result<(), String> {
        let day = chrono::NaiveDate::from_ymd_opt(2026, 1, 2).ok_or("invalid date")?;
        let midnight = time::midnight(day)?.0;
        let start = midnight - 1000;
        let mut first = Page::new(Cursor::default(), start);
        first.push(None, activity(start, midnight + 500))?;
        assert_eq!(first.segments[0].end_utc_ms, midnight);
        let mut next = Page::new(first.next, start);
        next.push(None, activity(start, midnight + 500))?;
        assert_eq!(next.segments[0].start_utc_ms, midnight);
        assert_eq!(next.browser_from, midnight);
        let mut identical = Page::new(next.next, start);
        identical.push(None, activity(start, midnight + 500))?;
        assert!(identical.segments.is_empty());
        let mut closed = Page::new(next.next, start);
        closed.push(Some(42), activity(start, midnight + 1000))?;
        assert_eq!(closed.segments[0].start_utc_ms, midnight);
        assert_eq!(closed.browser_from, midnight + 500);
        assert_eq!(
            closed.next,
            Cursor {
                after_id: 42,
                partial: None
            }
        );
        Ok(())
    }
}

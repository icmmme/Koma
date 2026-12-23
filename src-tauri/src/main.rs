//! Tauri 2 Windows desktop shell for Koma.
//!
//! The main window shows Journal activity. The collector runs in the background
//! and writes to SQLite independently of the window's visibility.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
#![forbid(unsafe_code)]

mod cloud_sync;
mod collector;
mod journal;
mod settings;
mod time;

use chrono::{Days, Local, NaiveDate};
use collector::CollectorControl;
use dg_core::rules::BlacklistSettings;
use dg_core::{RulesConfig, UtcMs};
use dg_runtime::{IdleProbe, LiveActivityState};
use dg_storage::Storage;
use dg_win::WinIdleProbe;
use serde::Serialize;
use settings::{load_settings_file, PrivacySettingsDto, PrivacySettingsPatch};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_updater::UpdaterExt;
use tracing::{info, warn};

const DEFAULT_RULES_TOML: &str = include_str!("../../configs/rules.toml");

struct DesktopIdleProbe(WinIdleProbe);

impl IdleProbe for DesktopIdleProbe {
    fn probe(&self) -> (bool, bool) {
        self.0.probe()
    }
}

pub(crate) struct DesktopState {
    collector: CollectorControl,
    blacklist: tokio::sync::watch::Sender<BlacklistSettings>,
    pub(crate) live_state: tokio::sync::watch::Receiver<Option<LiveActivityState>>,
    storage: Mutex<Storage>,
    db_path: PathBuf,
    settings_path: PathBuf,
    pub(crate) rules: RulesConfig,
    settings: Mutex<PrivacySettingsDto>,
    darkroom_deadline: Mutex<Option<Instant>>,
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

    fn toggle_darkroom(&self) -> Option<Instant> {
        let mut deadline = self
            .darkroom_deadline
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *deadline = if deadline.is_some() {
            None
        } else {
            Some(Instant::now() + Duration::from_secs(15 * 60))
        };
        self.blacklist
            .send_modify(|rules| rules.force_all = deadline.is_some());
        *deadline
    }

    fn expire_darkroom(&self, expected: Instant) {
        let mut deadline = self
            .darkroom_deadline
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        // An earlier timer must not end a later interval.
        if *deadline == Some(expected) {
            *deadline = None;
            self.blacklist.send_modify(|rules| rules.force_all = false);
        }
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

fn retention_cutoff_utc_ms(today: NaiveDate, retention_days: u32) -> Result<UtcMs, String> {
    let cutoff_date = today
        .checked_sub_days(Days::new(u64::from(retention_days)))
        .ok_or_else(|| "retention cutoff date overflow".to_string())?;
    time::midnight(cutoff_date)
}

fn purge_expired_history(
    db_path: &Path,
    retention_days: u32,
    today: NaiveDate,
) -> Result<usize, String> {
    if retention_days == 0 {
        return Ok(0);
    }
    let cutoff = retention_cutoff_utc_ms(today, retention_days)?;
    let storage = Storage::open(db_path).map_err(|e| format!("open db failed: {e}"))?;
    storage
        .purge_expired_details(retention_days, cutoff)
        .map_err(|e| format!("purge expired details: {e}"))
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

fn cloud_credentials(
    state: &DesktopState,
) -> Result<(MutexGuard<'_, PrivacySettingsDto>, String, String), String> {
    let settings = state
        .settings
        .lock()
        .map_err(|_| "settings lock unavailable")?;
    if !settings.cloud_sync_enabled {
        return Err("尚未启用云端同步".into());
    }
    let url = cloud_sync::normalize_base_url(&settings.cloud_sync_url)?;
    let token = settings
        .cloud_token(state.settings_dir())?
        .filter(|s| !s.trim().is_empty())
        .ok_or("请先配置上报密钥")?;
    Ok((settings, url, token))
}

#[tauri::command]
fn save_privacy_settings(
    state: State<'_, DesktopState>,
    partial: PrivacySettingsPatch,
) -> Result<PrivacySettingsDto, String> {
    update_privacy_settings(&state, partial)?;
    Ok(state.current_settings())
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
        let retention_changed = partial.retention_days.is_some();
        *saved = saved.commit_patch(&state.settings_path, partial)?;
        let mut next = saved.blacklist();
        state.blacklist.send_if_modified(|current| {
            next.force_all = current.force_all;
            if *current == next {
                return false;
            }
            *current = next;
            true
        });
        let new_retention = saved.retention_days;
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
    if let Some(retention_days) = retention_to_purge {
        purge_expired_history(&state.db_path, retention_days, Local::now().date_naive())?;
    }
    Ok(())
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
    let exit_handle = app.clone();
    let updater = app
        .updater_builder()
        .on_before_exit(move || {
            exit_handle.state::<DesktopState>().collector.shutdown();
            exit_handle.cleanup_before_exit();
        })
        .build()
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

    app.state::<DesktopState>().collector.shutdown();
    app.restart();
}

fn main() {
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
    let rules = RulesConfig::from_toml_str(DEFAULT_RULES_TOML).unwrap_or_default();
    let settings = load_settings_file(&settings_path);

    let mut collector_rules = rules.clone();
    collector_rules.blacklist = settings.blacklist();
    let (blacklist, updates) = tokio::sync::watch::channel(collector_rules.blacklist.clone());
    let (live_state_tx, live_state_rx) =
        tokio::sync::watch::channel::<Option<LiveActivityState>>(None);

    let storage = match Storage::open(&db_path) {
        Ok(s) => s,
        Err(err) => {
            warn!(%err, "failed to open persistent SQLite connection");
            return;
        }
    };

    let state = DesktopState {
        collector: CollectorControl::start(
            db_path.clone(),
            collector_rules,
            updates,
            live_state_tx,
        ),
        blacklist,
        live_state: live_state_rx,
        storage: Mutex::new(storage),
        db_path,
        settings_path,
        rules,
        settings: Mutex::new(settings),
        darkroom_deadline: Mutex::default(),
    };

    let res = tauri::Builder::default()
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
                        if let Some(deadline) = st.toggle_darkroom() {
                            let handle = app_handle.clone();
                            tauri::async_runtime::spawn(async move {
                                tokio::time::sleep_until(deadline.into()).await;
                                handle.state::<DesktopState>().expire_darkroom(deadline);
                            });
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

            // Purge expired raw events and redact old window titles in the background.
            let purge_handle = handle.clone();
            std::thread::spawn(move || {
                let st = purge_handle.state::<DesktopState>();
                let retention_days = st.current_settings().retention_days;
                if retention_days > 0 {
                    if let Err(err) = purge_expired_history(
                        &st.db_path,
                        retention_days,
                        Local::now().date_naive(),
                    ) {
                        warn!(%err, "failed to purge expired details on startup");
                    }
                }
            });

            // Non-blocking background cloud heartbeat & activity sync (no-op unless enabled).
            cloud_sync::spawn_cloud_sync_worker(handle.clone());

            info!("Koma desktop app initialized");
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            journal::get_journal_status,
            journal::get_journal_day,
            save_privacy_settings,
            open_data_folder,
            trigger_cloud_sync_now,
            fetch_cloud_monitor_bundle,
            start_main_drag,
            minimize_main_panel,
            toggle_maximize_main_panel,
            hide_main_panel,
            get_app_version,
            check_for_update,
            install_update,
        ])
        .build(tauri::generate_context!());

    match res {
        Ok(app) => app.run(|handle, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                handle.state::<DesktopState>().collector.shutdown();
            }
        }),
        Err(err) => warn!(%err, "Koma desktop initialization failed"),
    }
}

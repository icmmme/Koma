//! The resident process owns the tray, recorder, SQLite and sync. Only its
//! on-demand panel child creates a WebView.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
#![forbid(unsafe_code)]

mod cloud_sync;
mod collector;
mod journal;
mod panel;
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
use tauri::{AppHandle, Manager};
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

// A debug build can run beside the installed recorder without sharing storage or ports.
fn development_root() -> Option<PathBuf> {
    #[cfg(debug_assertions)]
    if let Some(path) = std::env::var_os("KOMA_DEV_DIR") {
        return Some(PathBuf::from(path).join("DriftGuard"));
    }
    None
}

fn data_dir() -> PathBuf {
    if let Some(root) = development_root() {
        return root;
    }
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

fn update_privacy_settings(
    state: &DesktopState,
    partial: PrivacySettingsPatch,
) -> Result<(), String> {
    let startup_toggle = partial.launch_at_startup;
    if startup_toggle.is_some() && development_root().is_some() {
        return Err("隔离开发环境不能修改 Windows 启动项".into());
    }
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

#[derive(Serialize)]
struct UpdateInfoDto {
    available: bool,
    current_version: String,
    version: Option<String>,
    body: Option<String>,
    date: Option<String>,
}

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

fn shutdown(app: &AppHandle) {
    app.state::<DesktopState>().collector.shutdown();
    app.state::<panel::Panel>().stop();
}

async fn install_update(app: AppHandle) -> Result<bool, String> {
    let exit_handle = app.clone();
    let updater = app
        .updater_builder()
        .on_before_exit(move || {
            shutdown(&exit_handle);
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

    shutdown(&app);
    app.restart();
}

fn main() {
    let _ = tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_env_filter("info")
        .try_init();
    let mode = std::env::args_os().nth(1);
    let context = tauri::generate_context!();
    if mode.as_deref() == Some(std::ffi::OsStr::new("--panel")) {
        panel::run(context);
        return;
    }
    let background = mode.as_deref() == Some(std::ffi::OsStr::new("--background"));
    run_recorder(context, background);
}

fn run_recorder(mut context: tauri::Context<tauri::Wry>, background: bool) {
    // Keep the existing single-instance wake-up port. No data or commands travel here.
    let port = if development_root().is_some() {
        18767
    } else {
        18766
    };
    let address = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let listener = match TcpListener::bind(address) {
        Ok(listener) => listener,
        Err(err) => {
            if !background {
                if let Err(e) = TcpStream::connect_timeout(&address, Duration::from_millis(400)) {
                    warn!(%err, %e, "cannot start or wake the recorder");
                }
            }
            return;
        }
    };
    context.config_mut().app.windows.clear();
    let dir = data_dir();
    let db_path = dir.join("driftguard.db");
    let settings_path = dir.join("settings.json");
    let rules = RulesConfig::from_toml_str(DEFAULT_RULES_TOML).unwrap_or_default();
    let settings = load_settings_file(&settings_path);
    // Upgrade an existing opt-in Run entry to the background-only command.
    #[cfg(not(test))]
    if !background && settings.launch_at_startup && development_root().is_none() {
        if let Err(err) = settings::sync_launch_at_startup(true) {
            warn!(%err, "failed to refresh login startup command");
        }
    }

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
        .manage(panel::Panel::default())
        .setup(move |app| {
            let handle = app.handle().clone();
            let wake = handle.clone();
            std::thread::spawn(move || {
                for stream in listener.incoming() {
                    let Ok(stream) = stream else { break };
                    drop(stream);
                    panel::open(&wake);
                }
            });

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
                    "open_main" => panel::open(app_handle),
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
                        panel::open(tray.app_handle());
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
            if !background {
                panel::open(&handle);
            }
            info!("Koma recorder initialized");
            Ok(())
        })
        .build(context);

    match res {
        Ok(app) => app.run(|handle, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                shutdown(handle);
            }
        }),
        Err(err) => warn!(%err, "Koma desktop initialization failed"),
    }
}

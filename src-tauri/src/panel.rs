//! Only the recorder launches a panel. Its inherited pipes carry typed commands
//! and replies, so no local port exposes journal data or accepts settings changes.
use crate::{cloud_sync, journal, DesktopState, PrivacySettingsPatch};
use serde::{Deserialize, Serialize};
use serde_json::value::{to_raw_value, RawValue};
use std::collections::HashMap;
use std::io::{self, BufRead, BufReader, BufWriter, Write};
use std::process::{Child, Command, Stdio};
use std::sync::{mpsc, Mutex};
use std::time::{Duration, Instant};
use tauri::{ipc::InvokeResponseBody, AppHandle, Manager, State};
use tokio::sync::oneshot;
use tracing::warn;

#[derive(Serialize, Deserialize)]
enum Request {
    Status,
    Day(Option<String>),
    Save(PrivacySettingsPatch),
    Sync,
    Cloud(Option<String>),
    CheckUpdate,
    InstallUpdate,
}

type Reply = Result<Box<RawValue>, String>;

#[derive(Serialize, Deserialize)]
enum Message {
    Focus,
    Quit,
    Reply(u64, Reply),
}

fn send(mut pipe: impl Write, value: &impl Serialize) -> io::Result<()> {
    serde_json::to_writer(&mut pipe, value)?;
    pipe.write_all(b"\n")?;
    pipe.flush()
}

fn receive<T: serde::de::DeserializeOwned>(pipe: impl BufRead, mut handle: impl FnMut(T)) {
    for line in pipe.lines() {
        let Ok(line) = line else { break };
        let Ok(value) = serde_json::from_str(&line) else {
            warn!("invalid panel message");
            break;
        };
        handle(value);
    }
}

// Recorder side. Each child gets its own reply queue. A slow cloud response
// from a closed panel can never be delivered to the next one.
struct Running {
    child: Child,
    tx: mpsc::Sender<Message>,
}

#[derive(Default)]
pub(crate) struct Panel(Mutex<Lifecycle>);

#[derive(Default)]
struct Lifecycle {
    running: Option<Running>,
    stopping: bool,
}

pub(crate) fn open(app: &AppHandle) {
    if let Err(err) = app.state::<Panel>().show(app) {
        warn!(%err, "cannot open Koma panel");
    }
}

impl Panel {
    fn show(&self, app: &AppHandle) -> io::Result<()> {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if state.stopping {
            return Ok(());
        }
        if let Some(panel) = state.running.as_mut() {
            if panel.child.try_wait()?.is_none() {
                return panel
                    .tx
                    .send(Message::Focus)
                    .map_err(|_| io::ErrorKind::BrokenPipe.into());
            }
        }
        let mut child = Command::new(std::env::current_exe()?)
            .arg("--panel")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()?;
        let input = child.stdin.take().ok_or(io::ErrorKind::BrokenPipe)?;
        let output = child.stdout.take().ok_or(io::ErrorKind::BrokenPipe)?;
        let (tx, rx) = mpsc::channel();
        state.running = Some(Running {
            child,
            tx: tx.clone(),
        });
        std::thread::spawn(move || {
            let mut input = BufWriter::new(input);
            for msg in rx {
                if send(&mut input, &msg).is_err() || matches!(msg, Message::Quit) {
                    break;
                }
            }
        });
        let app = app.clone();
        std::thread::spawn(move || {
            receive(BufReader::new(output), |(id, request): (u64, Request)| {
                let (app, tx) = (app.clone(), tx.clone());
                tauri::async_runtime::spawn(async move {
                    let result = dispatch(app, request).await;
                    let _ = tx.send(Message::Reply(id, result));
                });
            });
            let _ = tx.send(Message::Quit);
        });
        Ok(())
    }

    pub(crate) fn stop(&self) {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        state.stopping = true;
        if let Some(mut panel) = state.running.take() {
            let _ = panel.tx.send(Message::Quit);
            // A hung WebView must not hold the installer or the tray open.
            let deadline = Instant::now() + Duration::from_secs(3);
            while let Ok(None) = panel.child.try_wait() {
                if Instant::now() >= deadline {
                    if let Err(err) = panel.child.kill().and_then(|()| panel.child.wait()) {
                        warn!(%err, "failed to stop unresponsive panel");
                    }
                    break;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
        }
    }
}

fn json(value: impl Serialize) -> Reply {
    to_raw_value(&value).map_err(|err| err.to_string())
}

async fn dispatch(app: AppHandle, request: Request) -> Reply {
    let state = app.state::<DesktopState>();
    match request {
        Request::Status => json(journal::status(&state)),
        Request::Day(date) => json(journal::get_journal_day(&state, date)?),
        Request::Save(partial) => {
            crate::update_privacy_settings(&state, partial)?;
            json(state.current_settings())
        }
        Request::Sync => json(cloud_sync::trigger_cloud_sync_now_inner(&state).await?),
        Request::Cloud(date) => {
            json(cloud_sync::fetch_cloud_monitor_bundle_inner(&state, date).await?)
        }
        Request::CheckUpdate => json(crate::check_for_update(app).await?),
        Request::InstallUpdate => json(crate::install_update(app).await?),
    }
}

// Panel side. Keep cloud requests independent of local reads. JSON already
// serialized by the recorder can go straight into the Tauri response.
#[derive(Default)]
struct Pending {
    next_id: u64,
    replies: HashMap<u64, oneshot::Sender<Reply>>,
}

#[derive(Default)]
struct Link(Mutex<Pending>);

type Response = Result<InvokeResponseBody, String>;

impl Link {
    async fn call(&self, request: Request) -> Response {
        let (tx, rx) = oneshot::channel();
        {
            let mut pending = self.0.lock().unwrap_or_else(|e| e.into_inner());
            pending.next_id += 1;
            let id = pending.next_id;
            send(io::stdout().lock(), &(id, request)).map_err(|_| "后台采集进程已断开")?;
            pending.replies.insert(id, tx);
        }
        let raw = rx.await.map_err(|_| "后台采集进程已断开")??;
        Ok(InvokeResponseBody::Json(
            Box::<str>::from(raw).into_string(),
        ))
    }
}

fn listen(app: AppHandle) {
    receive(io::stdin().lock(), |message| match message {
        Message::Reply(id, result) => {
            let link = app.state::<Link>();
            let mut pending = link.0.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(tx) = pending.replies.remove(&id) {
                let _ = tx.send(result);
            }
        }
        Message::Focus => {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.unminimize();
                let _ = win.set_focus();
            }
        }
        // The writer drops its pipe immediately after this final message.
        Message::Quit => {}
    });
    // Do not leave a stale panel running if the recorder disappears.
    app.exit(0);
}

#[tauri::command]
async fn get_journal_status(link: State<'_, Link>) -> Response {
    link.call(Request::Status).await
}

#[tauri::command]
async fn get_journal_day(link: State<'_, Link>, date: Option<String>) -> Response {
    link.call(Request::Day(date)).await
}

#[tauri::command]
async fn save_privacy_settings(link: State<'_, Link>, partial: PrivacySettingsPatch) -> Response {
    link.call(Request::Save(partial)).await
}

#[tauri::command]
async fn trigger_cloud_sync_now(link: State<'_, Link>) -> Response {
    link.call(Request::Sync).await
}

#[tauri::command]
async fn fetch_cloud_monitor_bundle(link: State<'_, Link>, date: Option<String>) -> Response {
    link.call(Request::Cloud(date)).await
}

#[tauri::command]
async fn check_for_update(link: State<'_, Link>) -> Response {
    link.call(Request::CheckUpdate).await
}

#[tauri::command]
async fn install_update(link: State<'_, Link>) -> Response {
    link.call(Request::InstallUpdate).await
}

#[tauri::command]
fn get_app_version(app: AppHandle) -> String {
    app.package_info().version.to_string()
}

#[tauri::command]
fn open_data_folder() -> Result<(), String> {
    #[cfg(target_os = "windows")]
    Command::new("explorer")
        .arg(crate::data_dir())
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
fn start_main_drag(window: tauri::WebviewWindow) -> Result<(), String> {
    window.start_dragging().map_err(|e| e.to_string())
}

#[tauri::command]
fn minimize_main_panel(window: tauri::WebviewWindow) -> Result<(), String> {
    window.minimize().map_err(|e| e.to_string())
}

#[tauri::command]
fn toggle_maximize_main_panel(window: tauri::WebviewWindow) -> Result<bool, String> {
    let maximized = window.is_maximized().map_err(|e| e.to_string())?;
    if maximized {
        window.unmaximize()
    } else {
        window.maximize()
    }
    .map_err(|e| e.to_string())?;
    Ok(!maximized)
}

#[tauri::command]
fn close_main_panel(app: AppHandle) {
    app.exit(0);
}

pub(crate) fn run(context: tauri::Context<tauri::Wry>) {
    let result = tauri::Builder::default()
        .manage(Link::default())
        .setup(|app| {
            let handle = app.handle().clone();
            std::thread::spawn(move || listen(handle));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_journal_status,
            get_journal_day,
            save_privacy_settings,
            open_data_folder,
            trigger_cloud_sync_now,
            fetch_cloud_monitor_bundle,
            start_main_drag,
            minimize_main_panel,
            toggle_maximize_main_panel,
            close_main_panel,
            get_app_version,
            check_for_update,
            install_update,
        ])
        .run(context);
    if let Err(err) = result {
        warn!(%err, "Koma panel initialization failed");
    }
}

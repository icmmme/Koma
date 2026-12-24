use crate::{browser_pairing_token, DesktopIdleProbe};
use dg_core::{rules::BlacklistSettings, CoreEngine, RulesConfig, SystemSignal};
use dg_runtime::{CaptureProgress, LiveActivityState, Runtime};
use dg_storage::Storage;
use dg_win::{now_utc_and_mono, WinCollector, WinIdleProbe};
use serde::Serialize;
use std::path::PathBuf;
use std::sync::{atomic::Ordering, Arc, Mutex};
use std::thread::JoinHandle;
use tokio::sync::{mpsc, watch};
use tracing::warn;

struct Worker {
    signals: mpsc::Sender<SystemSignal>,
    handle: JoinHandle<()>,
}

#[derive(Default)]
pub(crate) struct CollectorControl {
    worker: Mutex<Option<Worker>>,
    progress: Arc<CaptureProgress>,
    error: Arc<Mutex<Option<String>>>,
}

#[derive(Serialize)]
pub(crate) struct CollectorStatus {
    pub status: &'static str,
    pub last_signal_ms: i64,
    pub last_write_ms: i64,
    pub error: Option<String>,
}

impl CollectorControl {
    pub fn start(
        db_path: PathBuf,
        rules: RulesConfig,
        blacklist: watch::Receiver<BlacklistSettings>,
        live: watch::Sender<Option<LiveActivityState>>,
    ) -> Self {
        let control = Self::default();
        let progress = control.progress.clone();
        let error = control.error.clone();
        let (signals, rx) = mpsc::channel(256);
        let tx = signals.clone();
        let handle = std::thread::spawn(move || {
            let run = || -> Result<(), String> {
                let rt = tokio::runtime::Builder::new_multi_thread()
                    .worker_threads(2)
                    .enable_all()
                    .build()
                    .map_err(|e| format!("采集线程初始化失败 {e}"))?;
                rt.block_on(async move {
                    let storage =
                        Storage::open(&db_path).map_err(|e| format!("无法打开记录库 {e}"))?;
                    let _collector = WinCollector::start(tx.clone())
                        .map_err(|e| format!("无法启动窗口采集 {e}"))?;
                    let bridge = match browser_pairing_token() {
                        Ok(token) => {
                            let port = if crate::development_root().is_some() {
                                18768
                            } else {
                                18765
                            };
                            dg_runtime::start_ext_server(port, token, tx.clone(), now_utc_and_mono)
                                .await
                        }
                        Err(err) => Err(err),
                    };
                    if let Err(err) = &bridge {
                        warn!(%err, "browser bridge unavailable, continuing Windows collection");
                    }
                    let probe = Arc::new(DesktopIdleProbe(WinIdleProbe::new()));
                    Runtime::with_idle_probe(CoreEngine::new(rules), storage, probe, tx)
                        .with_blacklist_updates(blacklist)
                        .with_live_state_sender(live)
                        .with_progress(progress)
                        .run(rx)
                        .await
                        .map_err(|e| format!("写入活动记录失败 {e}"))
                })
            };
            if let Err(message) = run() {
                warn!(%message, "collector stopped");
                *error.lock().unwrap_or_else(|e| e.into_inner()) = Some(message);
            }
        });
        Self {
            worker: Mutex::new(Some(Worker { signals, handle })),
            ..control
        }
    }

    pub fn status(&self) -> CollectorStatus {
        let last_signal_ms = self.progress.last_signal_ms.load(Ordering::Acquire);
        let last_write_ms = self.progress.last_write_ms.load(Ordering::Acquire);
        let stopped = self
            .worker
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .is_none_or(|w| w.handle.is_finished());
        let error = self.error.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let status = if stopped || error.is_some() {
            "stopped"
        } else if last_signal_ms == 0 {
            "starting"
        } else if now_utc_and_mono().0 .0.saturating_sub(last_signal_ms) > 45_000 {
            "degraded"
        } else {
            "running"
        };
        CollectorStatus {
            status,
            last_signal_ms,
            last_write_ms,
            error,
        }
    }

    pub fn is_running(&self) -> bool {
        self.status().status == "running"
    }

    pub fn shutdown(&self) {
        // Hold the guard through join so competing exit paths both wait for the commit.
        let mut worker = self.worker.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(Worker { signals, handle }) = worker.take() {
            let (utc_ms, mono_ms) = now_utc_and_mono();
            // The updater callback can run inside Tokio. blocking_send would panic there.
            if let Err(mpsc::error::TrySendError::Full(signal)) =
                signals.try_send(SystemSignal::Shutdown { utc_ms, mono_ms })
            {
                let _ = std::thread::spawn(move || signals.blocking_send(signal)).join();
            }
            if handle.join().is_err() {
                warn!("collector thread panicked before shutdown");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use dg_core::{MonoMs, Redacted, UtcMs};

    #[tokio::test]
    async fn concurrent_exit_paths_flush_open_activity_exactly_once() {
        let dir = std::env::temp_dir().join(format!("koma-exit-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("exit.db");
        let store = Storage::open(&db).unwrap();
        let (signals, rx) = mpsc::channel(1);
        let (utc, mono) = now_utc_and_mono();
        signals
            .try_send(SystemSignal::ForegroundChanged {
                utc_ms: UtcMs(utc.0 - 5_000),
                mono_ms: MonoMs(mono.0.saturating_sub(5_000)),
                process_name: Some("editor.exe".into()),
                title: Redacted::new("document".into()),
                metadata_json: None,
            })
            .unwrap();
        let progress = Arc::<CaptureProgress>::default();
        let runtime = Runtime::new(CoreEngine::new(RulesConfig::default()), store)
            .with_progress(progress.clone());
        let handle = std::thread::spawn(move || {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(runtime.run(rx))
                .unwrap();
        });
        let control = CollectorControl {
            worker: Mutex::new(Some(Worker { signals, handle })),
            progress,
            ..Default::default()
        };
        std::thread::scope(|scope| {
            scope.spawn(|| control.shutdown());
            control.shutdown();
        });
        assert_eq!(control.status().status, "stopped");
        assert!(control.status().last_write_ms >= utc.0);
        let rows = Storage::open(&db)
            .unwrap()
            .query_segments_between(UtcMs(utc.0 - 6000), UtcMs(utc.0 + 1))
            .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].process_name.as_deref(), Some("editor.exe"));
        assert!(rows[0].end_utc_ms.0 >= utc.0);
        std::fs::remove_dir_all(dir).unwrap();
    }
}

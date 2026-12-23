//! Single-actor runtime event loop for DriftGuard.
//!
//! `CoreEngine` is exclusively owned by this loop (zero shared `Arc<Mutex<...>>`).

#![forbid(unsafe_code)]

pub mod ext_server;

use dg_core::rules::BlacklistSettings;
use dg_core::{CoreEngine, Segment, SideEffect, SystemSignal, UtcMs};
use dg_storage::{Storage, StorageError};
pub use ext_server::{start_ext_server, ExtServerHandle};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use thiserror::Error;
use tokio::sync::{mpsc, watch};
use tracing::{debug, info};

#[derive(Debug, Error)]
pub enum RuntimeError {
    #[error("storage error: {0}")]
    Storage(#[from] StorageError),
}

/// Real-time snapshot of the currently unclosed active segment tracked by [`Runtime`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LiveActivityState {
    pub process_name: Option<String>,
    pub title: Option<String>,
    pub category: String,
    pub is_blacklisted: bool,
    pub is_idle: bool,
    pub start_utc_ms: UtcMs,
    pub last_heartbeat_utc_ms: UtcMs,
}

/// Pluggable level-2 idle context probe (audio output & screen change detection).
pub trait IdleProbe: Send + Sync + 'static {
    fn probe(&self) -> (bool, bool);
}

#[derive(Debug, Default)]
pub struct NoopIdleProbe;

impl IdleProbe for NoopIdleProbe {
    fn probe(&self) -> (bool, bool) {
        (false, false)
    }
}

/// UTC milliseconds for the most recently committed signal and its write.
/// A zero timestamp means the actor has not yet processed a signal.
#[derive(Debug, Default)]
pub struct CaptureProgress {
    pub last_signal_ms: AtomicI64,
    pub last_write_ms: AtomicI64,
}

impl From<&Segment> for LiveActivityState {
    fn from(seg: &Segment) -> Self {
        Self {
            process_name: seg.process_name.clone(),
            title: seg.title.as_ref().map(|title| title.expose().clone()),
            category: seg.category.clone(),
            is_blacklisted: seg.is_blacklisted,
            is_idle: seg.is_idle,
            start_utc_ms: seg.start_utc_ms,
            last_heartbeat_utc_ms: seg.end_utc_ms,
        }
    }
}

pub struct Runtime {
    engine: CoreEngine,
    storage: Storage,
    idle_probe: Option<(Arc<dyn IdleProbe>, mpsc::WeakSender<SystemSignal>)>,
    progress: Option<Arc<CaptureProgress>>,
    blacklist: Option<watch::Receiver<BlacklistSettings>>,
    live_state_tx: Option<watch::Sender<Option<LiveActivityState>>>,
}

impl Runtime {
    #[must_use]
    pub fn new(engine: CoreEngine, storage: Storage) -> Self {
        Self {
            engine,
            storage,
            idle_probe: None,
            progress: None,
            blacklist: None,
            live_state_tx: None,
        }
    }

    #[must_use]
    pub fn with_idle_probe(
        engine: CoreEngine,
        storage: Storage,
        idle_probe: Arc<dyn IdleProbe>,
        signal_tx: mpsc::Sender<SystemSignal>,
    ) -> Self {
        Self {
            // Do not keep the actor's own receiver alive after the collector exits.
            idle_probe: Some((idle_probe, signal_tx.downgrade())),
            ..Self::new(engine, storage)
        }
    }

    #[must_use]
    pub fn with_progress(mut self, progress: Arc<CaptureProgress>) -> Self {
        self.progress = Some(progress);
        self
    }

    #[must_use]
    pub fn with_blacklist_updates(mut self, receiver: watch::Receiver<BlacklistSettings>) -> Self {
        self.blacklist = Some(receiver);
        self
    }

    #[must_use]
    pub fn with_live_state_sender(mut self, tx: watch::Sender<Option<LiveActivityState>>) -> Self {
        self.live_state_tx = Some(tx);
        self
    }

    /// Run the single-owner event loop until a `Shutdown` signal arrives or the channel closes.
    pub async fn run(
        mut self,
        mut signal_rx: mpsc::Receiver<SystemSignal>,
    ) -> Result<(), RuntimeError> {
        info!("DriftGuard runtime actor started");
        if let Some(rx) = &mut self.blacklist {
            self.engine.update_blacklist(rx.borrow_and_update().clone());
        }
        self.storage.recover_capture(self.engine.rules())?;

        loop {
            tokio::select! {
                // A queued settings change must protect the current interval
                // before a queued switch, shutdown, or channel close saves it.
                biased;
                updated = recv_blacklist_update(&mut self.blacklist) => {
                    self.engine.update_blacklist(updated);
                    self.storage.persist_capture(&[], self.engine.active_segment())?;
                    self.publish_live_state();
                }
                maybe_signal = signal_rx.recv() => {
                    let Some(signal) = maybe_signal else {
                        let closed = self.engine.recover_unclosed_at_last_heartbeat()
                            .map(SideEffect::PersistSegment);
                        self.storage.persist_capture(closed.as_slice(), None)?;
                        self.publish_live_state();
                        break;
                    };
                    let is_shutdown = matches!(signal, SystemSignal::Shutdown { .. });
                    self.process_signal(signal)?;
                    if is_shutdown {
                        break;
                    }
                }
            }
        }

        info!("DriftGuard runtime actor stopped");
        Ok(())
    }

    fn publish_live_state(&self) {
        if let Some(tx) = &self.live_state_tx {
            tx.send_replace(self.engine.active_segment().map(LiveActivityState::from));
        }
    }

    fn process_signal(&mut self, signal: SystemSignal) -> Result<(), RuntimeError> {
        let signal_time = match &signal {
            SystemSignal::ForegroundChanged { utc_ms, .. }
            | SystemSignal::Heartbeat { utc_ms, .. }
            | SystemSignal::InputTick { utc_ms, .. }
            | SystemSignal::IdleContextResult { utc_ms, .. }
            | SystemSignal::SessionLocked { utc_ms, .. }
            | SystemSignal::SessionUnlocked { utc_ms, .. }
            | SystemSignal::Shutdown { utc_ms, .. } => *utc_ms,
        };
        let effects = self.engine.handle_signal(signal);
        self.storage
            .persist_capture(&effects, self.engine.active_segment())?;
        if let Some(progress) = &self.progress {
            progress
                .last_signal_ms
                .store(signal_time.0, Ordering::Release);
            progress
                .last_write_ms
                .store(chrono::Utc::now().timestamp_millis(), Ordering::Release);
        }
        self.publish_live_state();
        for effect in effects {
            match effect {
                SideEffect::PersistRawEvent(_) => {}
                SideEffect::PersistSegment(seg) => {
                    debug!(
                        category = %seg.category,
                        duration_ms = seg.duration_ms(),
                        is_blacklisted = seg.is_blacklisted,
                        is_idle = seg.is_idle,
                        "persisted segment"
                    );
                }
                SideEffect::ProbeIdleContext { utc_ms, mono_ms } => {
                    if let Some((probe, tx)) = &self.idle_probe {
                        let Some(tx_clone) = tx.upgrade() else {
                            continue;
                        };
                        let probe = Arc::clone(probe);
                        tokio::spawn(async move {
                            let res = tokio::time::timeout(
                                Duration::from_millis(500),
                                tokio::task::spawn_blocking(move || probe.probe()),
                            )
                            .await;

                            let (has_audio, screen_changed) =
                                res.ok().and_then(Result::ok).unwrap_or((false, false));

                            let _ = tx_clone
                                .send(SystemSignal::IdleContextResult {
                                    utc_ms,
                                    mono_ms,
                                    has_audio,
                                    screen_changed,
                                    is_reading_app: false,
                                })
                                .await;
                        });
                    } else {
                        debug!("level-2 idle context probe requested (no loopback channel)");
                    }
                }
            }
        }
        Ok(())
    }
}

async fn recv_blacklist_update(
    blacklist: &mut Option<watch::Receiver<BlacklistSettings>>,
) -> BlacklistSettings {
    if let Some(rx) = blacklist.as_mut() {
        if rx.changed().await.is_ok() {
            return rx.borrow_and_update().clone();
        }
        *blacklist = None;
    }
    std::future::pending().await
}

#[cfg(test)]
mod tests {
    use super::*;
    use dg_core::rules::{CATEGORY_BLACKLISTED, CATEGORY_POSSIBLE_IDLE};
    use dg_core::{MonoMs, Redacted, RulesConfig, UtcMs};
    use std::error::Error;
    use std::sync::atomic::{AtomicBool, Ordering};
    use tokio::sync::Notify;

    type TestResult = Result<(), Box<dyn Error + Send + Sync>>;

    struct MockAudioProbe {
        called: Arc<AtomicBool>,
        notify: Arc<Notify>,
    }

    impl IdleProbe for MockAudioProbe {
        fn probe(&self) -> (bool, bool) {
            self.called.store(true, Ordering::SeqCst);
            self.notify.notify_one();
            (true, false)
        }
    }

    async fn wait_for_live_state<F>(
        rx: &mut watch::Receiver<Option<LiveActivityState>>,
        predicate: F,
    ) -> Result<Option<LiveActivityState>, Box<dyn Error + Send + Sync>>
    where
        F: Fn(Option<&LiveActivityState>) -> bool,
    {
        loop {
            {
                let current = rx.borrow_and_update().clone();
                if predicate(current.as_ref()) {
                    return Ok(current);
                }
            }
            tokio::time::timeout(Duration::from_secs(2), rx.changed()).await??;
        }
    }

    fn foreground(ms: u64, title: &str) -> SystemSignal {
        SystemSignal::ForegroundChanged {
            utc_ms: UtcMs(ms as i64),
            mono_ms: MonoMs(ms),
            process_name: Some("code.exe".into()),
            title: Redacted::new(title.into()),
            metadata_json: None,
        }
    }

    fn tick(ms: u64) -> SystemSignal {
        SystemSignal::InputTick {
            utc_ms: UtcMs(ms as i64),
            mono_ms: MonoMs(ms),
            last_input_tick_ms: 42,
        }
    }

    #[test]
    fn failed_switch_preserves_committed_live_state_and_checkpoint() -> TestResult {
        let storage = Storage::open_in_memory()?;
        let tx = storage.read_transaction()?;
        tx.execute_batch(
            "CREATE TRIGGER reject_segment BEFORE INSERT ON segment
             BEGIN SELECT RAISE(ABORT, 'write failed'); END;",
        )?;
        tx.commit()?;
        let progress = Arc::new(CaptureProgress::default());
        let (live_tx, live_rx) = watch::channel(None);
        let mut runtime = Runtime::new(CoreEngine::new(RulesConfig::default()), storage)
            .with_progress(progress.clone())
            .with_live_state_sender(live_tx);
        runtime.process_signal(foreground(100, "first"))?;
        runtime.process_signal(tick(200))?;
        let saved = live_rx.borrow().clone();
        let write = progress.last_write_ms.load(Ordering::Acquire);
        assert!(runtime.process_signal(foreground(300, "next")).is_err());
        assert_eq!(*live_rx.borrow(), saved);
        assert_eq!(progress.last_signal_ms.load(Ordering::Acquire), 200);
        assert_eq!(progress.last_write_ms.load(Ordering::Acquire), write);
        assert_eq!(runtime.storage.count_raw_events()?, 1);
        assert_eq!(runtime.storage.segment_span()?, None);

        // Even an unsuccessful recovery must leave the checkpoint intact.
        assert!(runtime
            .storage
            .recover_capture(runtime.engine.rules())
            .is_err());
        let tx = runtime.storage.read_transaction()?;
        tx.execute_batch("DROP TRIGGER reject_segment")?;
        tx.commit()?;
        runtime.storage.recover_capture(runtime.engine.rules())?;
        let segments = runtime
            .storage
            .query_segments_between(UtcMs(0), UtcMs(500))?;
        assert_eq!(segments.len(), 1);
        assert_eq!(Some(LiveActivityState::from(&segments[0])), saved);
        assert_eq!(segments[0].duration_ms(), 100);
        Ok(())
    }

    #[test]
    fn idle_and_locked_ticks_advance_progress_without_fabricating_activity() -> TestResult {
        let progress = Arc::new(CaptureProgress::default());
        let mut runtime = Runtime::new(
            CoreEngine::new(RulesConfig::default()),
            Storage::open_in_memory()?,
        )
        .with_progress(progress.clone());
        runtime.process_signal(tick(1_000))?;
        for ms in [301_000, 303_000] {
            progress.last_write_ms.store(0, Ordering::Release);
            runtime.process_signal(tick(ms))?;
            assert_eq!(progress.last_signal_ms.load(Ordering::Acquire), ms as i64);
            assert!(progress.last_write_ms.load(Ordering::Acquire) > 0);
            if ms == 301_000 {
                assert!(runtime.engine.active_segment().is_some_and(|s| s.is_idle));
                runtime.process_signal(SystemSignal::SessionLocked {
                    utc_ms: UtcMs(302_000),
                    mono_ms: MonoMs(302_000),
                })?;
            }
        }
        assert!(runtime.engine.active_segment().is_none());
        runtime.storage.recover_capture(runtime.engine.rules())?;
        assert_eq!(
            runtime.storage.segment_span()?,
            Some((UtcMs(301_000), UtcMs(302_000)))
        );
        Ok(())
    }

    #[tokio::test]
    async fn restart_recovers_once_with_old_or_new_privacy_rules() -> TestResult {
        let dir = std::env::temp_dir().join(format!(
            "dg-recovery-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_micros()
        ));
        let path = dir.join("capture.db");
        let protected = BlacklistSettings {
            title_keywords: vec!["private".into()],
            ..Default::default()
        };
        for (base, protect_before_restart) in [(0, true), (10_000, false)] {
            let (tx, rx) = mpsc::channel(4);
            let (live_tx, mut live_rx) = watch::channel(None);
            let (settings_tx, settings_rx) = watch::channel(BlacklistSettings::default());
            let actor = Runtime::new(
                CoreEngine::new(RulesConfig::default()),
                Storage::open(&path)?,
            )
            .with_blacklist_updates(settings_rx)
            .with_live_state_sender(live_tx);
            let handle = tokio::spawn(actor.run(rx));
            tx.send(foreground(base + 100, "private")).await?;
            tx.send(tick(base + 400)).await?;
            wait_for_live_state(&mut live_rx, |s| {
                s.is_some_and(|v| v.last_heartbeat_utc_ms == UtcMs(base as i64 + 400))
            })
            .await?;
            if protect_before_restart {
                settings_tx.send(protected.clone())?;
                wait_for_live_state(&mut live_rx, |s| s.is_some_and(|v| v.is_blacklisted)).await?;
            }
            // A parallel reader must leave the actor's checkpoint alone.
            let reader = Storage::open(&path)?;
            let start = UtcMs(base as i64);
            let end = UtcMs(base as i64 + 1_000);
            assert!(reader.query_segments_between(start, end)?.is_empty());
            handle.abort();
            assert!(handle.await.is_err_and(|e| e.is_cancelled()));

            let mut rules = RulesConfig::default();
            if !protect_before_restart {
                rules.blacklist = protected.clone();
            }
            let (tx, rx) = mpsc::channel(2);
            tx.send(foreground(base + 800, "public")).await?;
            tx.send(SystemSignal::Shutdown {
                utc_ms: UtcMs(base as i64 + 900),
                mono_ms: MonoMs(base + 900),
            })
            .await?;
            Runtime::new(CoreEngine::new(rules), Storage::open(&path)?)
                .run(rx)
                .await?;
            reader.recover_capture(&RulesConfig::default())?;
            let segments = reader.query_segments_between(start, end)?;
            assert_eq!(segments.len(), 2);
            let recovered = &segments[0];
            assert_eq!(recovered.duration_ms(), 300);
            assert_eq!(recovered.end_utc_ms, UtcMs(base as i64 + 400));
            assert!(recovered.is_blacklisted);
            assert_eq!(recovered.category, CATEGORY_BLACKLISTED);
            assert!(recovered.title.is_none());
            assert!(recovered.process_name.is_none());
            assert!(recovered.rule_id.is_none());
            assert_eq!(segments[1].duration_ms(), 100);
            assert!(!segments[1].is_blacklisted);
        }
        std::fs::remove_dir_all(dir)?;
        Ok(())
    }

    #[tokio::test]
    async fn closing_all_collectors_finishes_even_with_probe_loopback() -> TestResult {
        let (tx, rx) = mpsc::channel(2);
        tx.send(foreground(10, "notes")).await?;
        tx.send(tick(20)).await?;
        let runtime = Runtime::with_idle_probe(
            CoreEngine::new(RulesConfig::default()),
            Storage::open_in_memory()?,
            Arc::new(NoopIdleProbe),
            tx,
        );
        tokio::time::timeout(Duration::from_secs(2), runtime.run(rx)).await??;
        Ok(())
    }

    #[tokio::test]
    async fn actor_loop_persists_segments_and_stops_on_shutdown() {
        let rules =
            RulesConfig::from_toml_str(include_str!("../../../configs/rules.toml")).unwrap();
        let engine = CoreEngine::new(rules);
        let storage = Storage::open_in_memory().unwrap();
        let (tx, rx) = mpsc::channel(16);

        tx.send(SystemSignal::ForegroundChanged {
            utc_ms: UtcMs(1_000),
            mono_ms: MonoMs(1_000),
            process_name: Some("code.exe".to_string()),
            title: Redacted::new("lib.rs".to_string()),
            metadata_json: None,
        })
        .await
        .unwrap();
        tx.send(SystemSignal::Shutdown {
            utc_ms: UtcMs(61_000),
            mono_ms: MonoMs(61_000),
        })
        .await
        .unwrap();

        let runtime = Runtime::new(engine, storage);
        runtime.run(rx).await.unwrap();
    }

    #[tokio::test]
    async fn level2_idle_probe_dispatches_and_feeds_back_context() {
        let rules =
            RulesConfig::from_toml_str(include_str!("../../../configs/rules.toml")).unwrap();
        let engine = CoreEngine::new(rules);
        let storage = Storage::open_in_memory().unwrap();
        let (tx, rx) = mpsc::channel(32);

        let called = Arc::new(AtomicBool::new(false));
        let notify = Arc::new(Notify::new());
        let probe = Arc::new(MockAudioProbe {
            called: Arc::clone(&called),
            notify: Arc::clone(&notify),
        });

        let runtime = Runtime::with_idle_probe(engine, storage, probe, tx.clone());
        let handle = tokio::spawn(runtime.run(rx));

        tx.send(SystemSignal::InputTick {
            utc_ms: UtcMs(1_000),
            mono_ms: MonoMs(1_000),
            last_input_tick_ms: 42,
        })
        .await
        .unwrap();
        // Trigger level-2 probe (>= 120s unchanged input)
        tx.send(SystemSignal::InputTick {
            utc_ms: UtcMs(125_000),
            mono_ms: MonoMs(125_000),
            last_input_tick_ms: 42,
        })
        .await
        .unwrap();

        notify.notified().await;
        assert!(called.load(Ordering::SeqCst));

        // Give the spawned probe task a moment to send IdleContextResult before Shutdown.
        tokio::time::sleep(Duration::from_millis(20)).await;
        tx.send(SystemSignal::Shutdown {
            utc_ms: UtcMs(126_000),
            mono_ms: MonoMs(126_000),
        })
        .await
        .unwrap();

        handle.await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn live_state_tracks_foreground_switch_heartbeat_and_lock() -> TestResult {
        let rules = RulesConfig::from_toml_str(include_str!("../../../configs/rules.toml"))?;
        let engine = CoreEngine::new(rules);
        let storage = Storage::open_in_memory()?;
        let (signal_tx, signal_rx) = mpsc::channel(32);
        let (live_tx, mut live_rx) = watch::channel(None);

        let runtime = Runtime::new(engine, storage).with_live_state_sender(live_tx);
        let handle = tokio::spawn(runtime.run(signal_rx));

        signal_tx
            .send(SystemSignal::ForegroundChanged {
                utc_ms: UtcMs(1_000),
                mono_ms: MonoMs(1_000),
                process_name: Some("code.exe".to_string()),
                title: Redacted::new("main.rs".to_string()),
                metadata_json: None,
            })
            .await?;

        let state = wait_for_live_state(&mut live_rx, |s| {
            s.is_some_and(|v| v.process_name.as_deref() == Some("code.exe"))
        })
        .await?;
        assert_eq!(
            state,
            Some(LiveActivityState {
                process_name: Some("code.exe".to_string()),
                title: Some("main.rs".to_string()),
                category: "开发工具".to_string(),
                is_blacklisted: false,
                is_idle: false,
                start_utc_ms: UtcMs(1_000),
                last_heartbeat_utc_ms: UtcMs(1_000),
            })
        );

        signal_tx
            .send(SystemSignal::Heartbeat {
                utc_ms: UtcMs(31_000),
                mono_ms: MonoMs(31_000),
            })
            .await?;
        let state = wait_for_live_state(&mut live_rx, |s| {
            s.is_some_and(|v| v.last_heartbeat_utc_ms == UtcMs(31_000))
        })
        .await?;
        assert_eq!(state.as_ref().map(|v| v.start_utc_ms), Some(UtcMs(1_000)));

        // Identical foreground updates heartbeat without resetting start_utc_ms.
        signal_tx
            .send(SystemSignal::ForegroundChanged {
                utc_ms: UtcMs(40_000),
                mono_ms: MonoMs(40_000),
                process_name: Some("code.exe".to_string()),
                title: Redacted::new("main.rs".to_string()),
                metadata_json: None,
            })
            .await?;
        let state = wait_for_live_state(&mut live_rx, |s| {
            s.is_some_and(|v| v.last_heartbeat_utc_ms == UtcMs(40_000))
        })
        .await?;
        assert_eq!(state.as_ref().map(|v| v.start_utc_ms), Some(UtcMs(1_000)));

        // Switching foreground opens a new live segment.
        signal_tx
            .send(SystemSignal::ForegroundChanged {
                utc_ms: UtcMs(50_000),
                mono_ms: MonoMs(50_000),
                process_name: Some("windowsterminal.exe".to_string()),
                title: Redacted::new("PowerShell".to_string()),
                metadata_json: None,
            })
            .await?;
        let state = wait_for_live_state(&mut live_rx, |s| {
            s.is_some_and(|v| v.process_name.as_deref() == Some("windowsterminal.exe"))
        })
        .await?;
        assert_eq!(
            state,
            Some(LiveActivityState {
                process_name: Some("windowsterminal.exe".to_string()),
                title: Some("PowerShell".to_string()),
                category: "终端与构建".to_string(),
                is_blacklisted: false,
                is_idle: false,
                start_utc_ms: UtcMs(50_000),
                last_heartbeat_utc_ms: UtcMs(50_000),
            })
        );

        // Locking clears the live active segment.
        signal_tx
            .send(SystemSignal::SessionLocked {
                utc_ms: UtcMs(60_000),
                mono_ms: MonoMs(60_000),
            })
            .await?;
        let state = wait_for_live_state(&mut live_rx, |s| s.is_none()).await?;
        assert_eq!(state, None);

        // Unlocking restores the last foreground with a fresh start timestamp.
        signal_tx
            .send(SystemSignal::SessionUnlocked {
                utc_ms: UtcMs(90_000),
                mono_ms: MonoMs(90_000),
            })
            .await?;
        let state = wait_for_live_state(&mut live_rx, |s| s.is_some()).await?;
        assert_eq!(
            state,
            Some(LiveActivityState {
                process_name: Some("windowsterminal.exe".to_string()),
                title: Some("PowerShell".to_string()),
                category: "终端与构建".to_string(),
                is_blacklisted: false,
                is_idle: false,
                start_utc_ms: UtcMs(90_000),
                last_heartbeat_utc_ms: UtcMs(90_000),
            })
        );

        signal_tx
            .send(SystemSignal::Shutdown {
                utc_ms: UtcMs(100_000),
                mono_ms: MonoMs(100_000),
            })
            .await?;
        let state = wait_for_live_state(&mut live_rx, |s| s.is_none()).await?;
        assert_eq!(state, None);

        handle.await??;
        Ok(())
    }

    #[tokio::test]
    async fn live_state_tracks_level1_and_level2_idle_transitions() -> TestResult {
        let rules = RulesConfig::from_toml_str(include_str!("../../../configs/rules.toml"))?;
        let engine = CoreEngine::new(rules);
        let storage = Storage::open_in_memory()?;
        let (signal_tx, signal_rx) = mpsc::channel(32);
        let (live_tx, mut live_rx) = watch::channel(None);

        let called = Arc::new(AtomicBool::new(false));
        let notify = Arc::new(Notify::new());
        let probe = Arc::new(MockAudioProbe {
            called: Arc::clone(&called),
            notify: Arc::clone(&notify),
        });

        let runtime = Runtime::with_idle_probe(engine, storage, probe, signal_tx.clone())
            .with_live_state_sender(live_tx);
        let handle = tokio::spawn(runtime.run(signal_rx));

        signal_tx
            .send(SystemSignal::ForegroundChanged {
                utc_ms: UtcMs(1_000),
                mono_ms: MonoMs(1_000),
                process_name: Some("code.exe".to_string()),
                title: Redacted::new("idle-check.rs".to_string()),
                metadata_json: None,
            })
            .await?;
        signal_tx
            .send(SystemSignal::InputTick {
                utc_ms: UtcMs(2_000),
                mono_ms: MonoMs(2_000),
                last_input_tick_ms: 7,
            })
            .await?;
        let active = wait_for_live_state(&mut live_rx, |s| {
            s.is_some_and(|v| v.last_heartbeat_utc_ms == UtcMs(2_000) && !v.is_idle)
        })
        .await?;
        assert_eq!(
            active.as_ref().and_then(|v| v.process_name.as_deref()),
            Some("code.exe")
        );

        // Trigger Level 2 probe (>= 120s unchanged input); audio playback extends idle to 1200s.
        signal_tx
            .send(SystemSignal::InputTick {
                utc_ms: UtcMs(125_000),
                mono_ms: MonoMs(125_000),
                last_input_tick_ms: 7,
            })
            .await?;
        notify.notified().await;
        assert!(called.load(Ordering::SeqCst));
        tokio::time::sleep(Duration::from_millis(20)).await;

        // Past default 300s threshold, but audio context keeps activity non-idle until 1200s.
        signal_tx
            .send(SystemSignal::InputTick {
                utc_ms: UtcMs(350_000),
                mono_ms: MonoMs(350_000),
                last_input_tick_ms: 7,
            })
            .await?;
        let probed = wait_for_live_state(&mut live_rx, |s| {
            s.is_some_and(|v| v.last_heartbeat_utc_ms == UtcMs(350_000))
        })
        .await?;
        assert_eq!(probed.as_ref().map(|v| v.is_idle), Some(false));

        // Past 1200s threshold -> enters PossibleIdle.
        signal_tx
            .send(SystemSignal::InputTick {
                utc_ms: UtcMs(1_205_000),
                mono_ms: MonoMs(1_205_000),
                last_input_tick_ms: 7,
            })
            .await?;
        let idle = wait_for_live_state(&mut live_rx, |s| s.is_some_and(|v| v.is_idle)).await?;
        assert_eq!(
            idle,
            Some(LiveActivityState {
                process_name: None,
                title: None,
                category: CATEGORY_POSSIBLE_IDLE.to_string(),
                is_blacklisted: false,
                is_idle: true,
                start_utc_ms: UtcMs(1_205_000),
                last_heartbeat_utc_ms: UtcMs(1_205_000),
            })
        );

        // New input returns immediately to the active foreground window.
        signal_tx
            .send(SystemSignal::InputTick {
                utc_ms: UtcMs(1_260_000),
                mono_ms: MonoMs(1_260_000),
                last_input_tick_ms: 99,
            })
            .await?;
        let resumed = wait_for_live_state(&mut live_rx, |s| {
            s.is_some_and(|v| !v.is_idle && v.start_utc_ms == UtcMs(1_260_000))
        })
        .await?;
        assert_eq!(
            resumed,
            Some(LiveActivityState {
                process_name: Some("code.exe".to_string()),
                title: Some("idle-check.rs".to_string()),
                category: "开发工具".to_string(),
                is_blacklisted: false,
                is_idle: false,
                start_utc_ms: UtcMs(1_260_000),
                last_heartbeat_utc_ms: UtcMs(1_260_000),
            })
        );

        signal_tx
            .send(SystemSignal::Shutdown {
                utc_ms: UtcMs(1_261_000),
                mono_ms: MonoMs(1_261_000),
            })
            .await?;
        handle.await??;
        Ok(())
    }

    #[tokio::test]
    async fn live_state_redacts_blacklisted_and_dynamic_blacklist_updates() -> TestResult {
        let rules = RulesConfig::from_toml_str(include_str!("../../../configs/rules.toml"))?;
        let initial_blacklist = rules.blacklist.clone();
        let engine = CoreEngine::new(rules);
        let storage = Storage::open_in_memory()?;
        let (signal_tx, signal_rx) = mpsc::channel(32);
        let (bl_tx, bl_rx) = watch::channel(initial_blacklist);
        let (live_tx, mut live_rx) = watch::channel(None);

        let runtime = Runtime::new(engine, storage)
            .with_blacklist_updates(bl_rx)
            .with_live_state_sender(live_tx);
        let handle = tokio::spawn(runtime.run(signal_rx));

        // 1. Initially blacklisted process is immediately redacted.
        signal_tx
            .send(SystemSignal::ForegroundChanged {
                utc_ms: UtcMs(1_000),
                mono_ms: MonoMs(1_000),
                process_name: Some("keepassxc.exe".to_string()),
                title: Redacted::new("CANARY_SECRET_PIN".to_string()),
                metadata_json: None,
            })
            .await?;
        let bl_state =
            wait_for_live_state(&mut live_rx, |s| s.is_some_and(|v| v.is_blacklisted)).await?;
        assert_eq!(
            bl_state,
            Some(LiveActivityState {
                process_name: None,
                title: None,
                category: CATEGORY_BLACKLISTED.to_string(),
                is_blacklisted: true,
                is_idle: false,
                start_utc_ms: UtcMs(1_000),
                last_heartbeat_utc_ms: UtcMs(1_000),
            })
        );

        // 2. Non-blacklisted foreground becomes redacted immediately when blacklist_updates arrives.
        signal_tx
            .send(SystemSignal::ForegroundChanged {
                utc_ms: UtcMs(10_000),
                mono_ms: MonoMs(10_000),
                process_name: Some("notepad.exe".to_string()),
                title: Redacted::new("Secret Draft Notes".to_string()),
                metadata_json: None,
            })
            .await?;
        let active_plain = wait_for_live_state(&mut live_rx, |s| {
            s.is_some_and(|v| v.process_name.as_deref() == Some("notepad.exe"))
        })
        .await?;
        assert_eq!(
            active_plain.as_ref().and_then(|v| v.title.as_deref()),
            Some("Secret Draft Notes")
        );

        bl_tx.send(BlacklistSettings {
            processes: vec!["notepad.exe".to_string()],
            title_keywords: Vec::new(),
            force_all: false,
        })?;
        let redacted_live =
            wait_for_live_state(&mut live_rx, |s| s.is_some_and(|v| v.is_blacklisted)).await?;
        assert_eq!(
            redacted_live,
            Some(LiveActivityState {
                process_name: None,
                title: None,
                category: CATEGORY_BLACKLISTED.to_string(),
                is_blacklisted: true,
                is_idle: false,
                start_utc_ms: UtcMs(10_000),
                last_heartbeat_utc_ms: UtcMs(10_000),
            })
        );

        // Dropping signal_tx without Shutdown recovers segment and clears live state to None.
        drop(signal_tx);
        let cleared = wait_for_live_state(&mut live_rx, |s| s.is_none()).await?;
        assert_eq!(cleared, None);

        handle.await??;
        Ok(())
    }
}

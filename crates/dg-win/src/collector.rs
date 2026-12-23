use crate::foreground::read_foreground_snapshot;
use crate::input::{now_utc_and_mono, read_last_input_tick_ms};
use dg_core::SystemSignal;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc as std_mpsc, Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
use thiserror::Error;
use tokio::sync::mpsc;
use tracing::debug;
use windows::Win32::Foundation::{LPARAM, WPARAM};
use windows::Win32::System::Threading::GetCurrentThreadId;
use windows::Win32::UI::Accessibility::{SetWinEventHook, UnhookWinEvent, HWINEVENTHOOK};
use windows::Win32::UI::WindowsAndMessaging::{
    GetMessageW, PeekMessageW, PostThreadMessageW, EVENT_OBJECT_NAMECHANGE,
    EVENT_SYSTEM_FOREGROUND, MSG, PM_NOREMOVE, WINEVENT_OUTOFCONTEXT, WINEVENT_SKIPOWNPROCESS,
    WM_QUIT,
};

static HOOK_NOTIFY_TX: Mutex<Option<std_mpsc::SyncSender<()>>> = Mutex::new(None);

#[derive(Debug, Error)]
pub enum WinCollectorError {
    #[error("WinEventHook collector already started in this process")]
    AlreadyRunning,
    #[error("failed to register SetWinEventHook")]
    HookRegistrationFailed,
    #[error("failed to start collector thread: {0}")]
    ThreadStart(#[from] std::io::Error),
}

/// Handle to stop the background Windows collector cleanly.
pub struct CollectorHandle {
    stop_flag: Arc<AtomicBool>,
    hook_thread_id: Option<u32>,
    hook_thread: Option<JoinHandle<()>>,
    sampler_thread: Option<JoinHandle<()>>,
}

impl CollectorHandle {
    pub fn shutdown(self) {
        drop(self);
    }
}

impl Drop for CollectorHandle {
    #[allow(unsafe_code)]
    fn drop(&mut self) {
        self.stop_flag.store(true, Ordering::Release);
        if let Some(tid) = self.hook_thread_id {
            // SAFETY: the hook thread created its message queue before sending its ID.
            let _ = unsafe { PostThreadMessageW(tid, WM_QUIT, WPARAM(0), LPARAM(0)) };
        }
        if let Some(hook) = self.hook_thread.take() {
            let _ = hook.join();
        }
        // Disconnect recv_timeout and interrupt a send waiting for channel capacity.
        let mut slot = HOOK_NOTIFY_TX.lock().unwrap_or_else(|e| e.into_inner());
        *slot = None;
        if let Some(sampler) = self.sampler_thread.take() {
            sampler.thread().unpark();
            let _ = sampler.join();
        }
    }
}

pub struct WinCollector;

impl WinCollector {
    /// Start the event-driven Win32 foreground hook, 1s input sampler, and 30s heartbeat.
    #[allow(unsafe_code)]
    pub fn start(
        signal_tx: mpsc::Sender<SystemSignal>,
    ) -> Result<CollectorHandle, WinCollectorError> {
        let (notify_tx, notify_rx) = std_mpsc::sync_channel::<()>(1);
        {
            let mut slot = HOOK_NOTIFY_TX.lock().unwrap_or_else(|e| e.into_inner());
            if slot.is_some() {
                return Err(WinCollectorError::AlreadyRunning);
            }
            *slot = Some(notify_tx);
        }
        // From here on, any startup error drops the handle and joins all threads
        // that have started, so a later start can install a fresh hook.
        let mut handle = CollectorHandle {
            stop_flag: Arc::new(AtomicBool::new(false)),
            hook_thread_id: None,
            hook_thread: None,
            sampler_thread: None,
        };
        let hook_stop = Arc::clone(&handle.stop_flag);
        let (ready_tx, ready_rx) = std_mpsc::sync_channel(1);

        let hook_thread = thread::Builder::new()
            .name("dg-win-hook".to_string())
            .spawn(move || {
                let mut msg = MSG::default();
                // SAFETY: the stack MSG is writable. Force creation of the thread
                // message queue so an immediate shutdown cannot miss WM_QUIT.
                let _ = unsafe { PeekMessageW(&mut msg, None, 0, 0, PM_NOREMOVE) };

                // SAFETY: Out-of-context WinEventHook runs on this dedicated message loop thread.
                // `win_event_proc` only triggers a non-blocking `try_send(())`.
                let hook_fg: HWINEVENTHOOK = unsafe {
                    SetWinEventHook(
                        EVENT_SYSTEM_FOREGROUND,
                        EVENT_SYSTEM_FOREGROUND,
                        None,
                        Some(win_event_proc),
                        0,
                        0,
                        WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS,
                    )
                };
                // SAFETY: Same as above for `EVENT_OBJECT_NAMECHANGE` (window title updates).
                let hook_name: HWINEVENTHOOK = unsafe {
                    SetWinEventHook(
                        EVENT_OBJECT_NAMECHANGE,
                        EVENT_OBJECT_NAMECHANGE,
                        None,
                        Some(win_event_proc),
                        0,
                        0,
                        WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS,
                    )
                };

                if hook_fg.is_invalid() || hook_name.is_invalid() {
                    if !hook_fg.is_invalid() {
                        // SAFETY: Valid hook handle registered above.
                        let _ = unsafe { UnhookWinEvent(hook_fg) };
                    }
                    if !hook_name.is_invalid() {
                        // SAFETY: Valid hook handle registered above.
                        let _ = unsafe { UnhookWinEvent(hook_name) };
                    }
                    let _ = ready_tx.send(Err(WinCollectorError::HookRegistrationFailed));
                    return;
                }

                // SAFETY: GetCurrentThreadId returns the calling thread's Win32 ID.
                let _ = ready_tx.send(Ok(unsafe { GetCurrentThreadId() }));

                while !hook_stop.load(Ordering::Acquire) {
                    // SAFETY: `msg` is a valid stack `MSG`; `GetMessageW` returns 0 on `WM_QUIT` or -1 on error.
                    let ret = unsafe { GetMessageW(&mut msg, None, 0, 0) };
                    if ret.0 <= 0 {
                        break;
                    }
                }

                // SAFETY: Both hook handles were verified valid and belong to this thread.
                let _ = unsafe { UnhookWinEvent(hook_fg) };
                // SAFETY: Same as above.
                let _ = unsafe { UnhookWinEvent(hook_name) };
            })?;
        handle.hook_thread = Some(hook_thread);
        handle.hook_thread_id = Some(
            ready_rx
                .recv()
                .map_err(|_| WinCollectorError::HookRegistrationFailed)??,
        );

        let sampler = Sampler {
            stop: Arc::clone(&handle.stop_flag),
            signal_tx,
            was_locked: false,
        };
        handle.sampler_thread = Some(
            thread::Builder::new()
                .name("dg-win-sampler".to_string())
                .spawn(move || sampler.run(notify_rx))?,
        );
        Ok(handle)
    }
}

// Both deadlines use the same monotonic origin. Skip missed periods after a
// suspend instead of generating a burst of synthetic samples on resume.
struct Schedule {
    start: Instant,
    next_tick: Instant,
    next_heartbeat: Instant,
}

impl Schedule {
    fn new(start: Instant) -> Self {
        Self {
            start,
            next_tick: start + Duration::from_secs(1),
            next_heartbeat: start + Duration::from_secs(30),
        }
    }

    fn due(&mut self, now: Instant) -> (bool, bool) {
        let tick = now >= self.next_tick;
        let heartbeat = now >= self.next_heartbeat;
        let elapsed = now.duration_since(self.start).as_secs();
        if tick {
            self.next_tick = self.start + Duration::from_secs(elapsed + 1);
        }
        if heartbeat {
            self.next_heartbeat = self.start + Duration::from_secs((elapsed / 30 + 1) * 30);
        }
        (tick, heartbeat)
    }
}

struct Sampler {
    stop: Arc<AtomicBool>,
    signal_tx: mpsc::Sender<SystemSignal>,
    was_locked: bool,
}

impl Sampler {
    fn run(mut self, notify_rx: std_mpsc::Receiver<()>) {
        let mut schedule = Schedule::new(Instant::now());
        self.emit_foreground();
        while !self.stop.load(Ordering::Acquire) && !self.signal_tx.is_closed() {
            let wait = schedule.next_tick.saturating_duration_since(Instant::now());
            let notified = match notify_rx.recv_timeout(wait) {
                Ok(()) => true,
                Err(std_mpsc::RecvTimeoutError::Timeout) => false,
                Err(std_mpsc::RecvTimeoutError::Disconnected) => break,
            };
            // Check deadlines even when the capacity-one notification queue is
            // continuously refilled. There is no unbounded burst-draining loop.
            let (tick, heartbeat) = schedule.due(Instant::now());
            if tick {
                if let Some(last_input_tick_ms) = read_last_input_tick_ms() {
                    let (utc_ms, mono_ms) = now_utc_and_mono();
                    if !self.send(SystemSignal::InputTick {
                        utc_ms,
                        mono_ms,
                        last_input_tick_ms,
                    }) {
                        break;
                    }
                }
            }
            if notified || heartbeat {
                self.emit_foreground();
            }
            if heartbeat {
                let (utc_ms, mono_ms) = now_utc_and_mono();
                if !self.send(SystemSignal::Heartbeat { utc_ms, mono_ms }) {
                    break;
                }
            }
        }
        debug!("dg-win sampler loop exited");
    }

    // Keep signal order under backpressure, but never block shutdown behind a
    // full queue whose consumer may itself be joining this thread.
    fn send(&self, mut signal: SystemSignal) -> bool {
        while !self.stop.load(Ordering::Acquire) {
            match self.signal_tx.try_send(signal) {
                Ok(()) => return true,
                Err(mpsc::error::TrySendError::Closed(_)) => break,
                Err(mpsc::error::TrySendError::Full(pending)) => {
                    signal = pending;
                    thread::park_timeout(Duration::from_millis(10));
                }
            }
        }
        false
    }

    fn emit_foreground(&mut self) {
        let Some(snap) = read_foreground_snapshot() else {
            return;
        };
        if snap.is_self {
            return;
        }

        let (utc_ms, mono_ms) = now_utc_and_mono();
        if snap.is_lock_screen {
            if !self.was_locked {
                self.was_locked = self.send(SystemSignal::SessionLocked { utc_ms, mono_ms });
            }
            return;
        }

        if self.was_locked {
            if !self.send(SystemSignal::SessionUnlocked { utc_ms, mono_ms }) {
                return;
            }
            self.was_locked = false;
        }
        self.send(SystemSignal::ForegroundChanged {
            utc_ms,
            mono_ms,
            process_name: snap.process_name,
            title: snap.title,
            metadata_json: None,
        });
    }
}

/// Win32 `WINEVENTPROC` callback.
///
/// Must stay non-blocking and minimal: only pokes a capacity-1 `SyncSender`.
#[allow(unsafe_code)]
unsafe extern "system" fn win_event_proc(
    _h_win_event_hook: HWINEVENTHOOK,
    _event: u32,
    _hwnd: windows::Win32::Foundation::HWND,
    id_object: i32,
    id_child: i32,
    _id_event_thread: u32,
    _dwms_event_time: u32,
) {
    // Filter out sub-element name changes (OBJID_WINDOW == 0, CHILDID_SELF == 0).
    if id_object != 0 || id_child != 0 {
        return;
    }
    if let Ok(slot) = HOOK_NOTIFY_TX.try_lock() {
        if let Some(tx) = &*slot {
            let _ = tx.try_send(());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use dg_core::{MonoMs, UtcMs};

    #[test]
    fn notification_bursts_and_resume_do_not_shift_sample_deadlines() {
        let start = Instant::now();
        let mut schedule = Schedule::new(start);
        let mut ticks = 0;
        let mut heartbeats = 0;
        for i in 1..=1_500 {
            let (tick, heartbeat) = schedule.due(start + Duration::from_millis(i * 41));
            ticks += u32::from(tick);
            heartbeats += u32::from(heartbeat);
        }
        assert_eq!((ticks, heartbeats), (61, 2));
        let resume = start + Duration::from_millis(179_500);
        assert_eq!(schedule.due(resume), (true, true));
        assert_eq!(schedule.due(resume), (false, false));
        assert_eq!(schedule.due(start + Duration::from_secs(180)), (true, true));
    }

    #[test]
    fn stop_interrupts_a_full_signal_queue() -> Result<(), Box<dyn std::error::Error>> {
        let (signal_tx, _rx) = mpsc::channel(1);
        let heartbeat = SystemSignal::Heartbeat {
            utc_ms: UtcMs(1),
            mono_ms: MonoMs(1),
        };
        signal_tx.try_send(heartbeat.clone())?;
        let stop = Arc::new(AtomicBool::new(false));
        let sampler = Sampler {
            stop: Arc::clone(&stop),
            signal_tx,
            was_locked: false,
        };
        let (tx, rx) = std_mpsc::channel();
        let worker = thread::spawn(move || {
            let _ = tx.send(sampler.send(heartbeat));
        });
        stop.store(true, Ordering::Release);
        worker.thread().unpark();
        assert!(!rx.recv_timeout(Duration::from_secs(1))?);
        assert!(worker.join().is_ok());
        Ok(())
    }
}

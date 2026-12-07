//! Windows collector and OS adapter boundary for DriftGuard.
//!
//! This is the only crate allowed to use `unsafe` Win32 APIs. Raw Win32 handles
//! (`HWND`, `HANDLE`, `HWINEVENTHOOK`, GDI handles) never leave this crate.

pub mod audio;
pub mod battery;
pub mod collector;
pub mod dpapi;
pub mod foreground;
pub mod input;
pub mod screen;
pub mod uia;

pub use audio::is_system_audio_playing;
pub use battery::{read_battery_status, BatteryStatus};
pub use collector::{CollectorHandle, WinCollector};
pub use dpapi::{load_or_create_master_key, protect_bytes, unprotect_bytes, DpapiError};
pub use foreground::{is_fullscreen_app_active, ForegroundSnapshot};
pub use input::{now_utc_and_mono, read_last_input_tick_ms};
pub use screen::ScreenChangeDetector;
pub use uia::{probe_app_context_with_timeout, probe_browser_url_with_timeout};

use std::sync::Mutex;

/// Stateful Windows level-2 idle context probe (Core Audio + 8x8 perceptual screen diff).
#[derive(Debug, Default)]
pub struct WinIdleProbe {
    screen: Mutex<ScreenChangeDetector>,
}

impl WinIdleProbe {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Probe whether system audio is playing or the foreground screen changed significantly.
    #[must_use]
    pub fn probe(&self) -> (bool, bool) {
        let has_audio = is_system_audio_playing();
        let screen_changed = self
            .screen
            .lock()
            .map(|mut det| det.check_foreground_changed())
            .unwrap_or(false);
        (has_audio, screen_changed)
    }
}

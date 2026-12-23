use crate::privacy::Redacted;
use crate::time::{MonoMs, UtcMs};
use chrono::NaiveDate;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum CoreError {
    #[error("failed to parse rules config: {0}")]
    RulesParse(#[from] toml::de::Error),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RawEventKind {
    ForegroundChanged,
    Heartbeat,
    InputTick,
    IdleContextResult,
    SessionLocked,
    SessionUnlocked,
    Shutdown,
}

impl RawEventKind {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ForegroundChanged => "foreground_changed",
            Self::Heartbeat => "heartbeat",
            Self::InputTick => "input_tick",
            Self::IdleContextResult => "idle_context_result",
            Self::SessionLocked => "session_locked",
            Self::SessionUnlocked => "session_unlocked",
            Self::Shutdown => "shutdown",
        }
    }

    #[must_use]
    pub fn from_db_str(s: &str) -> Option<Self> {
        match s {
            "foreground_changed" => Some(Self::ForegroundChanged),
            "heartbeat" => Some(Self::Heartbeat),
            "input_tick" => Some(Self::InputTick),
            "idle_context_result" => Some(Self::IdleContextResult),
            "session_locked" => Some(Self::SessionLocked),
            "session_unlocked" => Some(Self::SessionUnlocked),
            "shutdown" => Some(Self::Shutdown),
            _ => None,
        }
    }
}

#[derive(Debug, Clone)]
pub enum SystemSignal {
    ForegroundChanged {
        utc_ms: UtcMs,
        mono_ms: MonoMs,
        process_name: Option<String>,
        title: Redacted<String>,
        metadata_json: Option<Redacted<String>>,
    },
    Heartbeat {
        utc_ms: UtcMs,
        mono_ms: MonoMs,
    },
    InputTick {
        utc_ms: UtcMs,
        mono_ms: MonoMs,
        last_input_tick_ms: u64,
    },
    IdleContextResult {
        utc_ms: UtcMs,
        mono_ms: MonoMs,
        has_audio: bool,
        screen_changed: bool,
        is_reading_app: bool,
    },
    SessionLocked {
        utc_ms: UtcMs,
        mono_ms: MonoMs,
    },
    SessionUnlocked {
        utc_ms: UtcMs,
        mono_ms: MonoMs,
    },
    Shutdown {
        utc_ms: UtcMs,
        mono_ms: MonoMs,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RawEvent {
    pub utc_ms: UtcMs,
    pub mono_ms: MonoMs,
    pub kind: RawEventKind,
    pub process_name: Option<String>,
    pub title: Option<Redacted<String>>,
    pub metadata_json: Option<Redacted<String>>,
    pub is_blacklisted: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Segment {
    pub start_utc_ms: UtcMs,
    pub end_utc_ms: UtcMs,
    pub start_mono_ms: MonoMs,
    pub end_mono_ms: MonoMs,
    pub process_name: Option<String>,
    pub title: Option<Redacted<String>>,
    pub category: String,
    pub rule_id: Option<String>,
    pub is_blacklisted: bool,
    pub is_idle: bool,
}

impl Segment {
    #[must_use]
    pub const fn duration_ms(&self) -> u64 {
        MonoMs::saturating_duration_ms(self.start_mono_ms, self.end_mono_ms)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DailySummary {
    pub date: NaiveDate,
    pub total_ms: u64,
    pub identified_ms: u64,
    pub unidentified_ms: u64,
    pub blacklisted_ms: u64,
    pub possible_idle_ms: u64,
    pub by_category: BTreeMap<String, u64>,
    pub by_process: BTreeMap<String, u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SideEffect {
    PersistRawEvent(RawEvent),
    PersistSegment(Segment),
    ProbeIdleContext { utc_ms: UtcMs, mono_ms: MonoMs },
}

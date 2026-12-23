//! Koma activity capture, privacy rules, idle detection and daily summaries.

#![forbid(unsafe_code)]

pub mod engine;
pub mod idle;
pub mod model;
pub mod privacy;
pub mod rules;
pub mod time;

pub use engine::{replay_raw_events, summarize_day, CoreEngine};
pub use idle::{IdleContext, IdleLevel, IdleStateMachine};
pub use model::{
    CoreError, DailySummary, RawEvent, RawEventKind, Segment, SideEffect, SystemSignal,
};
pub use privacy::Redacted;
pub use rules::{RuleMatch, RulesConfig};
pub use time::{MonoMs, UtcMs};

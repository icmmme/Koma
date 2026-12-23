use crate::idle::{IdleContext, IdleLevel, IdleStateMachine};
use crate::model::{DailySummary, RawEvent, RawEventKind, Segment, SideEffect, SystemSignal};
use crate::privacy::Redacted;
use crate::rules::{
    RulesConfig, CATEGORY_BLACKLISTED, CATEGORY_POSSIBLE_IDLE, CATEGORY_UNIDENTIFIED,
};
use crate::time::{MonoMs, UtcMs};
use chrono::NaiveDate;
use std::collections::BTreeMap;

impl Segment {
    /// Apply current privacy settings to an open or interrupted activity. Once
    /// redacted, it must remain protected even if the user removes the rule.
    pub fn apply_blacklist(&mut self, rules: &RulesConfig) {
        if !self.is_idle
            && (self.is_blacklisted
                || rules.is_blacklisted(
                    self.process_name.as_deref(),
                    self.title.as_ref().map_or("", |t| t.expose().as_str()),
                ))
        {
            self.process_name = None;
            self.title = None;
            self.rule_id = None;
            self.is_blacklisted = true;
            self.category = CATEGORY_BLACKLISTED.into();
        }
    }
}

#[derive(Debug, Clone)]
pub struct CoreEngine {
    rules: RulesConfig,
    idle_sm: IdleStateMachine,
    active_segment: Option<Segment>,
    last_mono: Option<MonoMs>,
    is_locked: bool,
    last_foreground: Option<(Option<String>, Option<Redacted<String>>, bool)>,
}

impl CoreEngine {
    #[must_use]
    pub fn new(rules: RulesConfig) -> Self {
        let idle_sm = IdleStateMachine::new(rules.idle.clone());
        Self {
            rules,
            idle_sm,
            active_segment: None,
            last_mono: None,
            is_locked: false,
            last_foreground: None,
        }
    }

    #[must_use]
    pub const fn rules(&self) -> &RulesConfig {
        &self.rules
    }

    /// The open interval ends at the last trusted observation, including input
    /// ticks. Its duration may still be zero just after a foreground change.
    #[must_use]
    pub fn active_segment(&self) -> Option<&Segment> {
        self.active_segment.as_ref()
    }

    /// A newly protected foreground may already be buffered when settings change.
    pub fn update_blacklist(&mut self, blacklist: crate::rules::BlacklistSettings) {
        self.rules.blacklist = blacklist;
        if let Some(active) = &mut self.active_segment {
            active.apply_blacklist(&self.rules);
        }
        if let Some((process, title, protected)) = &mut self.last_foreground {
            if *protected
                || self.rules.is_blacklisted(
                    process.as_deref(),
                    title.as_ref().map_or("", |t| t.expose().as_str()),
                )
            {
                *process = None;
                *title = None;
                *protected = true;
            }
        }
    }

    fn clamp_mono(&mut self, mono_ms: MonoMs) -> MonoMs {
        let clamped = match self.last_mono {
            Some(prev) if mono_ms < prev => prev,
            _ => mono_ms,
        };
        self.last_mono = Some(clamped);
        clamped
    }

    fn record_heartbeat(&mut self, utc_ms: UtcMs, mono_ms: MonoMs) {
        if let Some(active) = &mut self.active_segment {
            active.end_utc_ms = utc_ms;
            active.end_mono_ms = mono_ms;
        }
    }

    fn close_active(&mut self, end_utc_ms: UtcMs, end_mono_ms: MonoMs) -> Option<Segment> {
        self.record_heartbeat(end_utc_ms, end_mono_ms);
        self.recover_unclosed_at_last_heartbeat()
    }

    /// Close an interrupted interval without attributing the gap before restart.
    #[must_use]
    pub fn recover_unclosed_at_last_heartbeat(&mut self) -> Option<Segment> {
        self.active_segment.take().filter(|s| s.duration_ms() > 0)
    }

    pub fn handle_signal(&mut self, signal: SystemSignal) -> Vec<SideEffect> {
        let mut effects = Vec::new();

        match signal {
            SystemSignal::ForegroundChanged {
                utc_ms,
                mono_ms,
                process_name,
                title,
                metadata_json,
            } => {
                let mono_ms = self.clamp_mono(mono_ms);
                self.record_heartbeat(utc_ms, mono_ms);

                // Blacklist interception happens BEFORE creating any downstream event or segment.
                let is_blacklisted = self
                    .rules
                    .is_blacklisted(process_name.as_deref(), title.expose());

                let process_name = if is_blacklisted { None } else { process_name };
                let (sanitized_title, sanitized_meta) = if is_blacklisted {
                    (None, None)
                } else {
                    (Some(title), metadata_json)
                };

                effects.push(SideEffect::PersistRawEvent(RawEvent {
                    utc_ms,
                    mono_ms,
                    kind: RawEventKind::ForegroundChanged,
                    process_name: process_name.clone(),
                    title: sanitized_title.clone(),
                    metadata_json: sanitized_meta,
                    is_blacklisted,
                }));

                self.last_foreground = Some((
                    process_name.clone(),
                    sanitized_title.clone(),
                    is_blacklisted,
                ));

                if !self.is_locked && self.idle_sm.level() != IdleLevel::PossibleIdle {
                    let is_same = self.active_segment.as_ref().is_some_and(|seg| {
                        !seg.is_idle
                            && seg.process_name == process_name
                            && seg.title == sanitized_title
                            && seg.is_blacklisted == is_blacklisted
                    });

                    if !is_same {
                        if let Some(closed) = self.close_active(utc_ms, mono_ms) {
                            effects.push(SideEffect::PersistSegment(closed));
                        }
                        self.open_foreground_segment(
                            utc_ms,
                            mono_ms,
                            process_name,
                            sanitized_title,
                            is_blacklisted,
                        );
                    }
                }
            }
            SystemSignal::Heartbeat { utc_ms, mono_ms } => {
                let mono_ms = self.clamp_mono(mono_ms);
                self.record_heartbeat(utc_ms, mono_ms);
                effects.push(SideEffect::PersistRawEvent(RawEvent {
                    utc_ms,
                    mono_ms,
                    kind: RawEventKind::Heartbeat,
                    process_name: None,
                    title: None,
                    metadata_json: None,
                    is_blacklisted: false,
                }));
            }
            SystemSignal::InputTick {
                utc_ms,
                mono_ms,
                last_input_tick_ms,
            } => {
                let mono_ms = self.clamp_mono(mono_ms);
                self.record_heartbeat(utc_ms, mono_ms);
                let is_reading = self.is_current_reading_app();
                let transition =
                    self.idle_sm
                        .on_input_tick(mono_ms, last_input_tick_ms, is_reading);

                if transition.should_probe_context {
                    effects.push(SideEffect::ProbeIdleContext { utc_ms, mono_ms });
                }
                self.apply_idle_transition(utc_ms, mono_ms, transition.level, &mut effects);
            }
            SystemSignal::IdleContextResult {
                utc_ms,
                mono_ms,
                has_audio,
                screen_changed,
                is_reading_app,
            } => {
                // Probe replies can arrive after a newer tick. They classify an
                // observation, but cannot extend it or move its boundary back.
                let (utc_ms, mono_ms) = self
                    .active_segment()
                    .map_or((utc_ms, mono_ms), |s| (s.end_utc_ms, s.end_mono_ms));
                let mono_ms = self.clamp_mono(mono_ms);
                let transition = self.idle_sm.on_context_result(
                    mono_ms,
                    IdleContext {
                        has_audio,
                        screen_changed,
                        is_reading_app: is_reading_app || self.is_current_reading_app(),
                    },
                );
                self.apply_idle_transition(utc_ms, mono_ms, transition.level, &mut effects);
            }
            SystemSignal::SessionLocked { utc_ms, mono_ms } => {
                let mono_ms = self.clamp_mono(mono_ms);
                self.is_locked = true;
                if let Some(closed) = self.close_active(utc_ms, mono_ms) {
                    effects.push(SideEffect::PersistSegment(closed));
                }
                effects.push(SideEffect::PersistRawEvent(RawEvent {
                    utc_ms,
                    mono_ms,
                    kind: RawEventKind::SessionLocked,
                    process_name: None,
                    title: None,
                    metadata_json: None,
                    is_blacklisted: false,
                }));
            }
            SystemSignal::SessionUnlocked { utc_ms, mono_ms } => {
                let mono_ms = self.clamp_mono(mono_ms);
                self.is_locked = false;
                self.record_heartbeat(utc_ms, mono_ms);
                self.idle_sm.reset_on_unlock(mono_ms);
                effects.push(SideEffect::PersistRawEvent(RawEvent {
                    utc_ms,
                    mono_ms,
                    kind: RawEventKind::SessionUnlocked,
                    process_name: None,
                    title: None,
                    metadata_json: None,
                    is_blacklisted: false,
                }));
                if let Some((proc_name, title, is_blacklisted)) = self.last_foreground.clone() {
                    self.open_foreground_segment(utc_ms, mono_ms, proc_name, title, is_blacklisted);
                }
            }
            SystemSignal::Shutdown { utc_ms, mono_ms } => {
                let mono_ms = self.clamp_mono(mono_ms);
                if let Some(closed) = self.close_active(utc_ms, mono_ms) {
                    effects.push(SideEffect::PersistSegment(closed));
                }
                effects.push(SideEffect::PersistRawEvent(RawEvent {
                    utc_ms,
                    mono_ms,
                    kind: RawEventKind::Shutdown,
                    process_name: None,
                    title: None,
                    metadata_json: None,
                    is_blacklisted: false,
                }));
            }
        }

        effects
    }

    fn is_current_reading_app(&self) -> bool {
        self.last_foreground
            .as_ref()
            .is_some_and(|(proc_name, title, is_blacklisted)| {
                if *is_blacklisted {
                    return false;
                }
                let title_str = title.as_ref().map_or("", |t| t.expose().as_str());
                self.rules.is_reading_app(proc_name.as_deref(), title_str)
            })
    }

    fn apply_idle_transition(
        &mut self,
        utc_ms: UtcMs,
        mono_ms: MonoMs,
        level: IdleLevel,
        effects: &mut Vec<SideEffect>,
    ) {
        if self.is_locked {
            return;
        }
        match level {
            IdleLevel::PossibleIdle => {
                let already_idle = self.active_segment.as_ref().is_some_and(|s| s.is_idle);
                if !already_idle {
                    if let Some(closed) = self.close_active(utc_ms, mono_ms) {
                        effects.push(SideEffect::PersistSegment(closed));
                    }
                    self.active_segment = Some(Segment {
                        start_utc_ms: utc_ms,
                        start_mono_ms: mono_ms,
                        end_utc_ms: utc_ms,
                        end_mono_ms: mono_ms,
                        process_name: None,
                        title: None,
                        category: CATEGORY_POSSIBLE_IDLE.to_string(),
                        rule_id: None,
                        is_blacklisted: false,
                        is_idle: true,
                    });
                }
            }
            IdleLevel::Active | IdleLevel::Level2Probing => {
                let was_idle = self.active_segment.as_ref().is_some_and(|s| s.is_idle);
                if was_idle {
                    if let Some(closed) = self.close_active(utc_ms, mono_ms) {
                        effects.push(SideEffect::PersistSegment(closed));
                    }
                    if let Some((proc_name, title, is_blacklisted)) = self.last_foreground.clone() {
                        self.open_foreground_segment(
                            utc_ms,
                            mono_ms,
                            proc_name,
                            title,
                            is_blacklisted,
                        );
                    }
                }
            }
        }
    }

    fn open_foreground_segment(
        &mut self,
        utc_ms: UtcMs,
        mono_ms: MonoMs,
        process_name: Option<String>,
        title: Option<Redacted<String>>,
        is_blacklisted: bool,
    ) {
        let (category, rule_id) = if is_blacklisted {
            (CATEGORY_BLACKLISTED.to_string(), None)
        } else {
            let title_str = title.as_ref().map_or("", |t| t.expose().as_str());
            match self.rules.match_rule(process_name.as_deref(), title_str) {
                Some(m) => (m.category, Some(m.rule_id)),
                None => (CATEGORY_UNIDENTIFIED.to_string(), None),
            }
        };

        self.active_segment = Some(Segment {
            start_utc_ms: utc_ms,
            start_mono_ms: mono_ms,
            end_utc_ms: utc_ms,
            end_mono_ms: mono_ms,
            process_name,
            title,
            category,
            rule_id,
            is_blacklisted,
            is_idle: false,
        });
    }

    fn reset_for_reboot(&mut self) {
        self.active_segment = None;
        self.last_mono = None;
        self.is_locked = false;
        self.last_foreground = None;
    }
}

/// Deterministically replay a chronological stream of stored `RawEvent`s into `Segment`s.
///
/// Preserves `is_blacklisted` flags from persisted events even when sensitive titles were stripped,
/// recovers unclosed segments at the last known heartbeat across crashes/reboots, and guarantees
/// non-overlapping segments.
#[must_use]
pub fn replay_raw_events(events: &[RawEvent], rules: RulesConfig) -> Vec<Segment> {
    let mut engine = CoreEngine::new(rules);
    let mut segments = Vec::new();
    let mut prev_mono: Option<MonoMs> = None;

    for ev in events {
        if let Some(pm) = prev_mono {
            if ev.mono_ms < pm {
                // Monotonic clock reset indicates process/OS reboot.
                if let Some(recovered) = engine.recover_unclosed_at_last_heartbeat() {
                    segments.push(recovered);
                }
                engine.reset_for_reboot();
            }
        }
        prev_mono = Some(ev.mono_ms);

        let effects = match ev.kind {
            RawEventKind::ForegroundChanged => {
                if ev.is_blacklisted {
                    let mono_ms = engine.clamp_mono(ev.mono_ms);
                    engine.record_heartbeat(ev.utc_ms, mono_ms);
                    engine.last_foreground = Some((None, None, true));
                    let mut out = Vec::new();
                    if !engine.is_locked && engine.idle_sm.level() != IdleLevel::PossibleIdle {
                        let already_same = engine
                            .active_segment
                            .as_ref()
                            .is_some_and(|s| !s.is_idle && s.is_blacklisted);
                        if !already_same {
                            if let Some(closed) = engine.close_active(ev.utc_ms, mono_ms) {
                                out.push(SideEffect::PersistSegment(closed));
                            }
                            engine.open_foreground_segment(ev.utc_ms, mono_ms, None, None, true);
                        }
                    }
                    out
                } else {
                    engine.handle_signal(SystemSignal::ForegroundChanged {
                        utc_ms: ev.utc_ms,
                        mono_ms: ev.mono_ms,
                        process_name: ev.process_name.clone(),
                        title: ev
                            .title
                            .clone()
                            .unwrap_or_else(|| Redacted::new(String::new())),
                        metadata_json: ev.metadata_json.clone(),
                    })
                }
            }
            RawEventKind::Heartbeat => engine.handle_signal(SystemSignal::Heartbeat {
                utc_ms: ev.utc_ms,
                mono_ms: ev.mono_ms,
            }),
            RawEventKind::SessionLocked => engine.handle_signal(SystemSignal::SessionLocked {
                utc_ms: ev.utc_ms,
                mono_ms: ev.mono_ms,
            }),
            RawEventKind::SessionUnlocked => engine.handle_signal(SystemSignal::SessionUnlocked {
                utc_ms: ev.utc_ms,
                mono_ms: ev.mono_ms,
            }),
            RawEventKind::Shutdown => engine.handle_signal(SystemSignal::Shutdown {
                utc_ms: ev.utc_ms,
                mono_ms: ev.mono_ms,
            }),
            RawEventKind::InputTick | RawEventKind::IdleContextResult => Vec::new(),
        };

        for eff in effects {
            if let SideEffect::PersistSegment(seg) = eff {
                segments.push(seg);
            }
        }
    }

    if let Some(recovered) = engine.recover_unclosed_at_last_heartbeat() {
        segments.push(recovered);
    }

    segments
}

/// Deterministic daily summary aggregator with midnight boundary splitting.
///
/// Guarantees: `identified_ms + unidentified_ms + blacklisted_ms + possible_idle_ms == total_ms`,
/// and `sum(by_category) == total_ms`.
#[must_use]
pub fn summarize_day(
    segments: &[Segment],
    date: NaiveDate,
    local_offset_secs: i32,
) -> Option<DailySummary> {
    let (day_start, day_end) = UtcMs::local_day_bounds(date, local_offset_secs)?;

    let mut total_ms = 0_u64;
    let mut identified_ms = 0_u64;
    let mut unidentified_ms = 0_u64;
    let mut blacklisted_ms = 0_u64;
    let mut possible_idle_ms = 0_u64;
    let mut by_category: BTreeMap<String, u64> = BTreeMap::new();
    let mut by_process: BTreeMap<String, u64> = BTreeMap::new();

    for seg in segments {
        let seg_dur = seg.duration_ms();
        if seg_dur == 0 {
            continue;
        }
        let s_utc = seg.start_utc_ms.as_i64();
        let e_utc = seg.end_utc_ms.as_i64();
        if e_utc <= day_start.as_i64() || s_utc >= day_end.as_i64() {
            continue;
        }

        let contrib_ms = if s_utc >= day_start.as_i64() && e_utc <= day_end.as_i64() {
            seg_dur
        } else {
            let wall_span = e_utc.saturating_sub(s_utc);
            if wall_span <= 0 {
                continue;
            }
            let overlap_start = s_utc.max(day_start.as_i64());
            let overlap_end = e_utc.min(day_end.as_i64());
            let overlap_wall = overlap_end.saturating_sub(overlap_start);
            if overlap_wall <= 0 {
                continue;
            }
            let scaled = (u128::from(seg_dur) * (overlap_wall as u128)) / (wall_span as u128);
            u64::try_from(scaled).unwrap_or(seg_dur)
        };

        if contrib_ms == 0 {
            continue;
        }

        total_ms = total_ms.saturating_add(contrib_ms);

        if seg.is_idle {
            possible_idle_ms = possible_idle_ms.saturating_add(contrib_ms);
        } else if seg.is_blacklisted {
            blacklisted_ms = blacklisted_ms.saturating_add(contrib_ms);
        } else if seg.rule_id.is_some() {
            identified_ms = identified_ms.saturating_add(contrib_ms);
        } else {
            unidentified_ms = unidentified_ms.saturating_add(contrib_ms);
        }

        *by_category.entry(seg.category.clone()).or_insert(0) += contrib_ms;
        if let Some(proc_name) = &seg.process_name {
            *by_process.entry(proc_name.clone()).or_insert(0) += contrib_ms;
        }
    }

    Some(DailySummary {
        date,
        total_ms,
        identified_ms,
        unidentified_ms,
        blacklisted_ms,
        possible_idle_ms,
        by_category,
        by_process,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_rules() -> RulesConfig {
        let raw = include_str!("../../../configs/rules.toml");
        RulesConfig::from_toml_str(raw).unwrap()
    }

    fn collect_segments(effects: &[SideEffect]) -> Vec<Segment> {
        effects
            .iter()
            .filter_map(|e| match e {
                SideEffect::PersistSegment(s) => Some(s.clone()),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn canary_blacklist_never_leaks_title_into_events_or_segments() {
        let mut engine = CoreEngine::new(test_rules());
        let canary = "CANARY_SECRET_99182736_BANK_PIN";

        let mut all_effects = Vec::new();
        all_effects.extend(engine.handle_signal(SystemSignal::ForegroundChanged {
            utc_ms: UtcMs(1_000_000),
            mono_ms: MonoMs(1_000),
            process_name: Some("keepassxc.exe".to_string()),
            title: Redacted::new(canary.to_string()),
            metadata_json: Some(Redacted::new(format!("{{\"secret\":\"{canary}\"}}"))),
        }));
        all_effects.extend(engine.handle_signal(SystemSignal::ForegroundChanged {
            utc_ms: UtcMs(1_060_000),
            mono_ms: MonoMs(61_000),
            process_name: Some("msedge.exe".to_string()),
            title: Redacted::new(format!("My Account - {canary} [InPrivate]")),
            metadata_json: None,
        }));
        all_effects.extend(engine.handle_signal(SystemSignal::Shutdown {
            utc_ms: UtcMs(1_120_000),
            mono_ms: MonoMs(121_000),
        }));

        let serialized = format!("{all_effects:?}");
        assert!(!serialized.contains(canary));

        for effect in &all_effects {
            match effect {
                SideEffect::PersistRawEvent(ev) => {
                    if ev.kind == RawEventKind::ForegroundChanged {
                        assert!(ev.is_blacklisted);
                    }
                    assert!(ev.title.is_none());
                    assert!(ev.metadata_json.is_none());
                }
                SideEffect::PersistSegment(seg) => {
                    assert!(seg.is_blacklisted);
                    assert!(seg.title.is_none());
                    let json = serde_json::to_string(seg).unwrap();
                    assert!(!json.contains(canary));
                }
                SideEffect::ProbeIdleContext { .. } => {}
            }
        }
    }

    #[test]
    fn ledger_invariants_across_switching_lock_idle_and_midnight() {
        let mut engine = CoreEngine::new(test_rules());
        let mut effects = Vec::new();

        // 2026-11-27 23:50:00 UTC+8 = 2026-11-27 15:50:00 UTC
        let day1 = NaiveDate::from_ymd_opt(2026, 11, 27).unwrap();
        let day2 = NaiveDate::from_ymd_opt(2026, 11, 28).unwrap();
        let offset = 8 * 3600;
        let (d1_start, d1_end) = UtcMs::local_day_bounds(day1, offset).unwrap();
        let base_utc = d1_end.as_i64() - 10 * 60_000; // 23:50:00 local

        // 23:50 - 00:05 (15 min across midnight) on code.exe
        effects.extend(engine.handle_signal(SystemSignal::ForegroundChanged {
            utc_ms: UtcMs(base_utc),
            mono_ms: MonoMs(10_000),
            process_name: Some("code.exe".to_string()),
            title: Redacted::new("driftguard - Visual Studio Code".to_string()),
            metadata_json: None,
        }));
        // 00:05 - 00:15 (10 min) on unknown app
        effects.extend(engine.handle_signal(SystemSignal::ForegroundChanged {
            utc_ms: UtcMs(base_utc + 15 * 60_000),
            mono_ms: MonoMs(10_000 + 15 * 60_000),
            process_name: Some("unknown.exe".to_string()),
            title: Redacted::new("random window".to_string()),
            metadata_json: None,
        }));
        // Lock at 00:15 for 20 min (must NOT be counted)
        effects.extend(engine.handle_signal(SystemSignal::SessionLocked {
            utc_ms: UtcMs(base_utc + 25 * 60_000),
            mono_ms: MonoMs(10_000 + 25 * 60_000),
        }));
        effects.extend(engine.handle_signal(SystemSignal::SessionUnlocked {
            utc_ms: UtcMs(base_utc + 45 * 60_000),
            mono_ms: MonoMs(10_000 + 45 * 60_000),
        }));
        // Shutdown at 00:50 (5 min after unlock)
        effects.extend(engine.handle_signal(SystemSignal::Shutdown {
            utc_ms: UtcMs(base_utc + 50 * 60_000),
            mono_ms: MonoMs(10_000 + 50 * 60_000),
        }));

        let segments = collect_segments(&effects);
        assert_eq!(segments.len(), 3);

        // Invariant 1: No overlap and non-negative duration
        for pair in segments.windows(2) {
            assert!(pair[0].end_mono_ms <= pair[1].start_mono_ms);
            assert!(pair[0].duration_ms() > 0);
        }

        // Invariant 2 & 3: Daily summary sums match total_ms
        let s1 = summarize_day(&segments, day1, offset).unwrap();
        let s2 = summarize_day(&segments, day2, offset).unwrap();
        assert_eq!(d1_start.local_date(offset), Some(day1));

        assert_eq!(s1.total_ms, 10 * 60_000);
        assert_eq!(s1.identified_ms, 10 * 60_000);
        assert_eq!(
            s1.identified_ms + s1.unidentified_ms + s1.blacklisted_ms + s1.possible_idle_ms,
            s1.total_ms
        );

        assert_eq!(s2.total_ms, (5 + 10 + 5) * 60_000);
        assert_eq!(
            s2.identified_ms + s2.unidentified_ms + s2.blacklisted_ms + s2.possible_idle_ms,
            s2.total_ms
        );
        assert_eq!(s2.by_category.values().sum::<u64>(), s2.total_ms);
    }

    #[test]
    fn delayed_media_probe_resumes_at_latest_tick_without_overlapping_idle() {
        let mut engine = CoreEngine::new(RulesConfig::default());
        engine.handle_signal(SystemSignal::ForegroundChanged {
            utc_ms: UtcMs(0),
            mono_ms: MonoMs(0),
            process_name: Some("player.exe".into()),
            title: Redacted::new("movie".into()),
            metadata_json: None,
        });
        for ms in [1_000, 121_000, 301_000, 302_000] {
            engine.handle_signal(SystemSignal::InputTick {
                utc_ms: UtcMs(ms as i64),
                mono_ms: MonoMs(ms),
                last_input_tick_ms: 1,
            });
        }
        let effects = engine.handle_signal(SystemSignal::IdleContextResult {
            utc_ms: UtcMs(121_000),
            mono_ms: MonoMs(121_000),
            has_audio: true,
            screen_changed: false,
            is_reading_app: false,
        });
        let segments = collect_segments(&effects);
        assert_eq!(segments.len(), 1);
        assert!(segments[0].is_idle);
        assert_eq!(segments[0].end_utc_ms, UtcMs(302_000));
        assert_eq!(segments[0].duration_ms(), 1_000);
        assert!(engine.active_segment().is_some_and(|s| {
            !s.is_idle && s.start_utc_ms == UtcMs(302_000) && s.duration_ms() == 0
        }));
        assert!(engine.recover_unclosed_at_last_heartbeat().is_none());
    }

    #[test]
    fn crash_recovery_closes_at_last_heartbeat_without_inflating_gap() {
        let mut engine = CoreEngine::new(test_rules());
        engine.handle_signal(SystemSignal::ForegroundChanged {
            utc_ms: UtcMs(1_000),
            mono_ms: MonoMs(1_000),
            process_name: Some("code.exe".to_string()),
            title: Redacted::new("main.rs".to_string()),
            metadata_json: None,
        });
        engine.handle_signal(SystemSignal::Heartbeat {
            utc_ms: UtcMs(31_000),
            mono_ms: MonoMs(31_000),
        });

        let recovered = engine.recover_unclosed_at_last_heartbeat().unwrap();
        assert_eq!(recovered.duration_ms(), 30_000);
        assert_eq!(recovered.end_utc_ms, UtcMs(31_000));
    }
}

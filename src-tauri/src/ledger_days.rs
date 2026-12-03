use chrono::{Days, Local, NaiveDate, TimeZone};
use dg_core::{
    apply_user_corrections, build_blocks_and_attributions, Attribution, AttributionSource,
    AttributionStatus, BlockConfig, BuiltBlock, MonoMs, Plan, RuleCache, RulesConfig, Segment,
    Todo, UserCorrection, UtcMs,
};
use dg_storage::{DailyPlanTotalRow, Storage, StoredAutoAttribution};
use std::collections::{BTreeMap, BTreeSet};

pub fn midnight(date: NaiveDate) -> Result<UtcMs, String> {
    // In some time zones a forward transition skips local midnight.
    let start = date.and_hms_opt(0, 0, 0).ok_or("invalid date")?;
    for minutes in 0..=1440 {
        if let Some(t) = Local
            .from_local_datetime(&(start + chrono::Duration::minutes(minutes)))
            .earliest()
        {
            return Ok(UtcMs(t.timestamp_millis()));
        }
    }
    Err("no local day boundary".into())
}

#[derive(Default)]
pub struct Day {
    pub segments: Vec<Segment>,
    legacy_keys: BTreeMap<String, String>,
}

impl Day {
    fn push(&mut self, seg: &Segment, start: i64, end: i64) {
        let mut part = seg.clone();
        let wall = i128::from(seg.end_utc_ms.0) - i128::from(seg.start_utc_ms.0);
        // Use cumulative boundaries so rounding never loses a millisecond at midnight.
        let mono = |at: i64| {
            let offset = (i128::from(at) - i128::from(seg.start_utc_ms.0))
                * i128::from(seg.duration_ms())
                / wall;
            MonoMs(seg.start_mono_ms.0 + offset as u64)
        };
        part.start_utc_ms = UtcMs(start);
        part.end_utc_ms = UtcMs(end);
        part.start_mono_ms = mono(start);
        part.end_mono_ms = mono(end);
        if start != seg.start_utc_ms.0 {
            self.legacy_keys.insert(
                format!("{start}:{}", part.start_mono_ms.0),
                format!("{}:{}", seg.start_utc_ms.0, seg.start_mono_ms.0),
            );
        }
        self.segments.push(part);
    }
}

pub fn split_days(
    segments: &[Segment],
    start: i64,
    end: i64,
) -> Result<BTreeMap<NaiveDate, Day>, String> {
    let mut days = BTreeMap::<NaiveDate, Day>::new();
    let mut cached = None;
    for seg in segments {
        let mut at = start.max(seg.start_utc_ms.0);
        let stop = end.min(seg.end_utc_ms.0);
        while at < stop {
            let date = Local
                .timestamp_millis_opt(at)
                .single()
                .ok_or("invalid segment date")?
                .date_naive();
            let boundary = match cached {
                Some((d, b)) if d == date => b,
                _ => midnight(date.checked_add_days(Days::new(1)).ok_or("date overflow")?)?.0,
            };
            cached = Some((date, boundary));
            let next = stop.min(boundary);
            days.entry(date).or_default().push(seg, at, next);
            at = next;
        }
    }
    Ok(days)
}

pub struct AttributionInputs<'a> {
    pub plans: &'a [Plan],
    pub todos: &'a [Todo],
    pub cache: &'a RuleCache,
    pub rules: &'a RulesConfig,
    pub corrections: &'a [UserCorrection],
    pub auto_attributions: &'a [StoredAutoAttribution],
}

fn is_deterministic_plan_match(attr: &Attribution) -> bool {
    matches!(
        attr.source,
        AttributionSource::Rule | AttributionSource::Cache
    ) && attr.plan_id != "unidentified"
        && !attr.plan_id.starts_with("category:")
}

fn apply_auto_attributions(
    blocks: Vec<BuiltBlock>,
    auto_attributions: &[StoredAutoAttribution],
    legacy_keys: &BTreeMap<String, String>,
) -> Vec<BuiltBlock> {
    if auto_attributions.is_empty() {
        return blocks;
    }
    let mut by_key: BTreeMap<&str, &StoredAutoAttribution> = BTreeMap::new();
    for row in auto_attributions {
        by_key.insert(row.block_key.as_str(), row);
    }

    blocks
        .into_iter()
        .map(|mut bb| {
            if bb.block.merge_reason == "idle_block" || bb.block.merge_reason == "blacklisted_block"
            {
                return bb;
            }
            // Priority: user_correction > deterministic rule/cache > persisted AI auto_attribution > lexical BM25
            if bb
                .attributions
                .iter()
                .any(|a| a.source == AttributionSource::UserCorrection)
            {
                return bb;
            }
            if bb.attributions.iter().any(is_deterministic_plan_match) {
                return bb;
            }
            let matched = by_key.get(bb.block_key.as_str()).copied().or_else(|| {
                legacy_keys
                    .get(&bb.block_key)
                    .and_then(|old| by_key.get(old.as_str()).copied())
            });
            if let Some(ai) = matched {
                let status = if ai.status.eq_ignore_ascii_case("final") {
                    AttributionStatus::Final
                } else {
                    AttributionStatus::Tentative
                };
                let source = match ai.source.as_str() {
                    "vision_llm" => AttributionSource::VisionLlm,
                    _ => AttributionSource::TextLlm,
                };
                bb.attributions = vec![Attribution {
                    plan_id: ai.plan_id.clone(),
                    duration_ms: bb.duration_ms(),
                    status,
                    source,
                    confidence: ai.confidence,
                    evidence: ai.evidence.clone(),
                }];
            }
            bb
        })
        .collect()
}

impl AttributionInputs<'_> {
    pub fn settle(&self, day: &Day) -> Vec<BuiltBlock> {
        let blocks = build_blocks_and_attributions(
            &day.segments,
            self.plans,
            self.todos,
            self.cache,
            self.rules,
            &BlockConfig::default(),
        );
        let corrected = if day.legacy_keys.is_empty() {
            apply_user_corrections(&blocks, self.corrections)
        } else {
            let mut corrections = self.corrections.to_vec();
            for (new, old) in &day.legacy_keys {
                if !self.corrections.iter().any(|c| &c.block_key == new) {
                    corrections.extend(
                        self.corrections
                            .iter()
                            .filter(|c| &c.block_key == old)
                            .cloned()
                            .map(|mut c| {
                                c.block_key = new.clone();
                                c
                            }),
                    );
                }
            }
            apply_user_corrections(&blocks, &corrections)
        };
        apply_auto_attributions(corrected, self.auto_attributions, &day.legacy_keys)
    }
}

#[derive(PartialEq, Eq)]
struct HistorySignature {
    before_utc_ms: i64,
    revision: (i64, i64),
    context_json: String,
    materialized: Vec<DailyPlanTotalRow>,
}

#[derive(Default)]
pub struct History {
    signature: Option<HistorySignature>,
    pub totals: BTreeMap<String, u64>,
    pub days: BTreeMap<NaiveDate, (u64, BTreeMap<String, u64>)>,
}

impl History {
    pub fn refresh(
        &mut self,
        db: &Storage,
        before: UtcMs,
        inputs: &AttributionInputs<'_>,
    ) -> Result<(), String> {
        let version = db.history_revision(before).map_err(|e| e.to_string())?;
        let raw_materialized = db
            .query_daily_plan_totals_between("0000-01-01", "9999-12-31")
            .map_err(|e| e.to_string())?;
        let mut materialized = Vec::new();
        for row in raw_materialized {
            let Ok(date) = NaiveDate::parse_from_str(&row.date_iso, "%Y-%m-%d") else {
                continue;
            };
            let next_day = date.checked_add_days(Days::new(1)).ok_or("date overflow")?;
            if midnight(next_day)?.0 <= before.0 {
                materialized.push(row);
            }
        }
        let context = serde_json::to_string(&(
            inputs.plans,
            inputs.todos,
            inputs.cache,
            inputs.corrections,
            inputs.rules,
            inputs.auto_attributions,
        ))
        .map_err(|e| e.to_string())?;
        let signature = HistorySignature {
            before_utc_ms: before.0,
            revision: version,
            context_json: context,
            materialized: materialized.clone(),
        };
        if self.signature.as_ref() == Some(&signature) {
            return Ok(());
        }

        let mut mat_by_day: BTreeMap<NaiveDate, Vec<DailyPlanTotalRow>> = BTreeMap::new();
        for row in materialized {
            if let Ok(date) = NaiveDate::parse_from_str(&row.date_iso, "%Y-%m-%d") {
                mat_by_day.entry(date).or_default().push(row);
            }
        }

        let segments = db
            .query_segments_between(UtcMs(i64::MIN), before)
            .map_err(|e| e.to_string())?;
        let days = split_days(&segments, i64::MIN, before.0)?;
        let all_dates: BTreeSet<NaiveDate> = days
            .keys()
            .copied()
            .chain(mat_by_day.keys().copied())
            .collect();

        self.days.clear();
        self.totals.clear();
        for date in all_dates {
            let mut settled_total = 0_u64;
            let mut settled_plans = BTreeMap::new();
            if let Some(day) = days.get(&date) {
                for block in inputs.settle(day) {
                    if block.block.merge_reason == "idle_block" {
                        continue;
                    }
                    settled_total = settled_total.saturating_add(block.duration_ms());
                    for a in block.attributions {
                        if inputs.plans.iter().any(|p| p.id == a.plan_id) {
                            *settled_plans.entry(a.plan_id).or_default() += a.duration_ms;
                        }
                    }
                }
            }

            if let Some(mat_rows) = mat_by_day.get(&date) {
                let mut mat_total = 0_u64;
                let mut mat_plans = BTreeMap::new();
                for row in mat_rows {
                    mat_total = mat_total.saturating_add(row.duration_ms);
                    if inputs.plans.iter().any(|p| p.id == row.plan_id) {
                        *mat_plans.entry(row.plan_id.clone()).or_default() += row.duration_ms;
                    }
                }
                let day_total = settled_total.max(mat_total);
                for (plan_id, ms) in &mat_plans {
                    *self.totals.entry(plan_id.clone()).or_default() += *ms;
                }
                self.days.insert(date, (day_total, mat_plans));
            } else {
                for (plan_id, ms) in &settled_plans {
                    *self.totals.entry(plan_id.clone()).or_default() += *ms;
                }
                self.days.insert(date, (settled_total, settled_plans));
            }
        }
        self.signature = Some(signature);
        Ok(())
    }
}

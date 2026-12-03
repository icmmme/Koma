use crate::adapter::extract_context;
use crate::matcher::{classify_activity, MatchDecision, MatchKind};
use crate::model::{Attribution, AttributionSource, AttributionStatus, Block, Segment};
use crate::plan::{Plan, RuleCache, Todo, UserCorrection};
use crate::rules::{RulesConfig, CATEGORY_BLACKLISTED, CATEGORY_POSSIBLE_IDLE};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BlockConfig {
    pub max_block_duration_ms: u64,
    pub gap_split_ms: u64,
    pub short_interrupt_max_ms: u64,
    pub interrupt_cum_max_ms: u64,
    pub interrupt_cum_max_ratio: f64,
    pub interrupt_max_switches: u32,
    pub mixed_split_min_ms: u64,
}

impl Default for BlockConfig {
    fn default() -> Self {
        Self {
            max_block_duration_ms: 1_800_000, // 30 min
            gap_split_ms: 120_000,            // 2 min
            short_interrupt_max_ms: 30_000,   // 30 s
            interrupt_cum_max_ms: 120_000,    // 2 min
            interrupt_cum_max_ratio: 0.10,    // 10%
            interrupt_max_switches: 5,        // 5 switches
            mixed_split_min_ms: 300_000,      // 5 min
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InterleaveTag {
    pub label: String,
    pub duration_ms: u64,
    pub switch_count: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BuiltBlock {
    pub block_key: String,
    pub block: Block,
    pub attributions: Vec<Attribution>,
    pub interleave_summary: Vec<InterleaveTag>,
    pub segment_count: usize,
}

impl BuiltBlock {
    #[must_use]
    pub const fn duration_ms(&self) -> u64 {
        crate::time::MonoMs::saturating_duration_ms(
            self.block.start_mono_ms,
            self.block.end_mono_ms,
        )
    }
}

struct ClassifiedSeg<'a> {
    seg: &'a Segment,
    decision: MatchDecision,
}

struct BucketAccum {
    bucket_id: String,
    plan_id_value: String,
    label: String,
    is_plan: bool,
    total_ms: u64,
    max_single_ms: u64,
    switch_count: u32,
    best_source: AttributionSource,
    best_confidence: f32,
    best_evidence: String,
}

/// Group ordered `segments` into activity blocks and settle `Attribution`s
/// with:
/// - Mixed-plan splitting (>= `mixed_split_min_ms`, default 5 minutes)
/// - Anti-slacking dual-threshold settlement for non-plan short switches
/// - Collapsed `InterleaveTag`s for clean timeline rendering
#[must_use]
pub fn build_blocks_and_attributions(
    segments: &[Segment],
    plans: &[Plan],
    todos: &[Todo],
    cache: &RuleCache,
    rules: &RulesConfig,
    cfg: &BlockConfig,
) -> Vec<BuiltBlock> {
    if segments.is_empty() {
        return Vec::new();
    }

    let mut groups: Vec<Vec<&Segment>> = Vec::new();
    let mut current: Vec<&Segment> = Vec::new();
    let mut current_dur_ms: u64 = 0;

    for seg in segments {
        if seg.duration_ms() == 0 {
            continue;
        }
        let should_split = if let Some(prev) = current.last() {
            let same_state =
                prev.is_idle == seg.is_idle && prev.is_blacklisted == seg.is_blacklisted;
            let mono_gap = seg.start_mono_ms.as_u64() > prev.end_mono_ms.as_u64();
            let utc_gap = seg
                .start_utc_ms
                .as_i64()
                .saturating_sub(prev.end_utc_ms.as_i64())
                >= i64::try_from(cfg.gap_split_ms).unwrap_or(i64::MAX);
            let exceeds_max =
                current_dur_ms.saturating_add(seg.duration_ms()) > cfg.max_block_duration_ms;

            !same_state || mono_gap || utc_gap || exceeds_max
        } else {
            false
        };

        if should_split && !current.is_empty() {
            groups.push(std::mem::take(&mut current));
            current_dur_ms = 0;
        }
        current_dur_ms = current_dur_ms.saturating_add(seg.duration_ms());
        current.push(seg);
    }
    if !current.is_empty() {
        groups.push(current);
    }

    groups
        .into_iter()
        .map(|group| settle_group(&group, plans, todos, cache, rules, cfg))
        .collect()
}

fn settle_group(
    group: &[&Segment],
    plans: &[Plan],
    todos: &[Todo],
    cache: &RuleCache,
    rules: &RulesConfig,
    cfg: &BlockConfig,
) -> BuiltBlock {
    let first = group[0];
    let last = group[group.len() - 1];
    let block_dur = group.iter().map(|s| s.duration_ms()).sum::<u64>();
    let block_key = format!(
        "{}:{}",
        first.start_utc_ms.as_i64(),
        first.start_mono_ms.as_u64()
    );

    if first.is_idle {
        return BuiltBlock {
            block_key,
            block: Block {
                start_utc_ms: first.start_utc_ms,
                end_utc_ms: last.end_utc_ms,
                start_mono_ms: first.start_mono_ms,
                end_mono_ms: last.end_mono_ms,
                merge_reason: "idle_block".to_string(),
            },
            attributions: vec![Attribution {
                plan_id: format!("category:{CATEGORY_POSSIBLE_IDLE}"),
                duration_ms: block_dur,
                status: AttributionStatus::Final,
                source: AttributionSource::Rule,
                confidence: 1.0,
                evidence: "two-level idle state machine".to_string(),
            }],
            interleave_summary: Vec::new(),
            segment_count: group.len(),
        };
    }

    if first.is_blacklisted {
        return BuiltBlock {
            block_key,
            block: Block {
                start_utc_ms: first.start_utc_ms,
                end_utc_ms: last.end_utc_ms,
                start_mono_ms: first.start_mono_ms,
                end_mono_ms: last.end_mono_ms,
                merge_reason: "blacklisted_block".to_string(),
            },
            attributions: vec![Attribution {
                plan_id: format!("category:{CATEGORY_BLACKLISTED}"),
                duration_ms: block_dur,
                status: AttributionStatus::Final,
                source: AttributionSource::Rule,
                confidence: 1.0,
                evidence: "blacklisted privacy boundary (timer only)".to_string(),
            }],
            interleave_summary: Vec::new(),
            segment_count: group.len(),
        };
    }

    let classified: Vec<ClassifiedSeg<'_>> = group
        .iter()
        .map(|seg| {
            let ctx = extract_context(seg.process_name.as_deref(), seg.title.as_ref(), None);
            let decision = classify_activity(&ctx, plans, todos, cache, rules);
            ClassifiedSeg { seg, decision }
        })
        .collect();

    let mut buckets: BTreeMap<String, BucketAccum> = BTreeMap::new();
    let mut prev_bucket_id: Option<String> = None;

    for item in &classified {
        let seg_dur = item.seg.duration_ms();
        let bucket_id = item.decision.bucket_id();
        let plan_id_value = match &item.decision.kind {
            MatchKind::Plan { plan_id, .. } => plan_id.clone(),
            MatchKind::CategoryOnly { category, .. } => format!("category:{category}"),
            MatchKind::Unidentified => bucket_id.clone(),
        };
        let label = item.decision.display_label().to_string();
        let is_run_switch = prev_bucket_id.as_deref() != Some(bucket_id.as_str());
        prev_bucket_id = Some(bucket_id.clone());

        let entry = buckets
            .entry(bucket_id.clone())
            .or_insert_with(|| BucketAccum {
                bucket_id,
                plan_id_value,
                label,
                is_plan: item.decision.is_plan(),
                total_ms: 0,
                max_single_ms: 0,
                switch_count: 0,
                best_source: item.decision.source,
                best_confidence: item.decision.confidence,
                best_evidence: item.decision.evidence.clone(),
            });

        entry.total_ms = entry.total_ms.saturating_add(seg_dur);
        entry.max_single_ms = entry.max_single_ms.max(seg_dur);
        if is_run_switch {
            entry.switch_count = entry.switch_count.saturating_add(1);
        }
        if item.decision.confidence > entry.best_confidence {
            entry.best_confidence = item.decision.confidence;
            entry.best_source = item.decision.source;
            entry.best_evidence = item.decision.evidence.clone();
        }
    }

    let mut ordered: Vec<BucketAccum> = buckets.into_values().collect();
    ordered.sort_by(|a, b| {
        b.total_ms
            .cmp(&a.total_ms)
            .then_with(|| b.is_plan.cmp(&a.is_plan))
            .then_with(|| a.bucket_id.cmp(&b.bucket_id))
    });

    let mut primary = ordered.remove(0);
    let mut attributions = Vec::new();
    let mut interleave_summary = Vec::new();
    let mut merged_into_primary_ms = 0_u64;

    for other in ordered {
        interleave_summary.push(InterleaveTag {
            label: other.label.clone(),
            duration_ms: other.total_ms,
            switch_count: other.switch_count,
        });

        let should_absorb = if other.is_plan {
            // Secondary long-term plan splits only when meeting minimum threshold (default 5 min).
            other.total_ms < cfg.mixed_split_min_ms
        } else {
            // Non-plan interruption absorbs ONLY when all micro-interruption checks pass.
            let ratio = if block_dur > 0 {
                other.total_ms as f64 / block_dur as f64
            } else {
                0.0
            };
            other.max_single_ms <= cfg.short_interrupt_max_ms
                && other.total_ms < cfg.interrupt_cum_max_ms
                && ratio < cfg.interrupt_cum_max_ratio
                && other.switch_count < cfg.interrupt_max_switches
        };

        if should_absorb {
            merged_into_primary_ms = merged_into_primary_ms.saturating_add(other.total_ms);
        } else {
            attributions.push(Attribution {
                plan_id: other.plan_id_value,
                duration_ms: other.total_ms,
                status: AttributionStatus::Tentative,
                source: other.best_source,
                confidence: other.best_confidence,
                evidence: other.best_evidence,
            });
        }
    }

    primary.total_ms = primary.total_ms.saturating_add(merged_into_primary_ms);
    attributions.insert(
        0,
        Attribution {
            plan_id: primary.plan_id_value,
            duration_ms: primary.total_ms,
            status: AttributionStatus::Tentative,
            source: primary.best_source,
            confidence: primary.best_confidence,
            evidence: primary.best_evidence,
        },
    );

    BuiltBlock {
        block_key,
        block: Block {
            start_utc_ms: first.start_utc_ms,
            end_utc_ms: last.end_utc_ms,
            start_mono_ms: first.start_mono_ms,
            end_mono_ms: last.end_mono_ms,
            merge_reason: if group.len() == 1 {
                "single_segment".to_string()
            } else {
                "contiguous_activity_block".to_string()
            },
        },
        attributions,
        interleave_summary,
        segment_count: group.len(),
    }
}

/// Overlay `UserCorrection`s on top of auto-computed blocks without mutating raw facts.
/// Precedence: `UserCorrection > Final auto > Tentative auto`.
#[must_use]
pub fn apply_user_corrections(
    blocks: &[BuiltBlock],
    corrections: &[UserCorrection],
) -> Vec<BuiltBlock> {
    let mut latest_by_block: BTreeMap<&str, &UserCorrection> = BTreeMap::new();
    for corr in corrections {
        let replace = latest_by_block
            .get(corr.block_key.as_str())
            .is_none_or(|prev| corr.created_utc_ms >= prev.created_utc_ms);
        if replace {
            latest_by_block.insert(corr.block_key.as_str(), corr);
        }
    }

    blocks
        .iter()
        .map(|bb| {
            let mut out = bb.clone();
            if let Some(corr) = latest_by_block.get(bb.block_key.as_str()) {
                let target_plan = corr
                    .plan_id
                    .clone()
                    .unwrap_or_else(|| "category:其他电脑活动".to_string());
                let evidence = corr
                    .note
                    .clone()
                    .unwrap_or_else(|| "user manual correction".to_string());
                out.attributions = vec![Attribution {
                    plan_id: target_plan,
                    duration_ms: bb.duration_ms(),
                    status: AttributionStatus::Final,
                    source: AttributionSource::UserCorrection,
                    confidence: 1.0,
                    evidence,
                }];
            }
            out
        })
        .collect()
}

/// Verify the 3 core ledger invariants across `segments` and `blocks`:
/// 1. Segments have no overlap and non-negative duration;
/// 2. Each block satisfies `sum(attributions.duration_ms) == block.duration_ms`;
/// 3. Total block duration equals total segment duration.
pub fn verify_ledger_invariants(segments: &[Segment], blocks: &[BuiltBlock]) -> Result<(), String> {
    for pair in segments.windows(2) {
        if pair[0].end_mono_ms > pair[1].start_mono_ms {
            return Err(format!(
                "overlapping segments: {} > {}",
                pair[0].end_mono_ms.as_u64(),
                pair[1].start_mono_ms.as_u64()
            ));
        }
    }

    for bb in blocks {
        let attr_sum: u64 = bb.attributions.iter().map(|a| a.duration_ms).sum();
        let block_dur = bb.duration_ms();
        if attr_sum != block_dur {
            return Err(format!(
                "block {} attribution sum ({attr_sum}) != block duration ({block_dur})",
                bb.block_key
            ));
        }
    }

    let seg_sum: u64 = segments.iter().map(Segment::duration_ms).sum();
    let block_sum: u64 = blocks.iter().map(BuiltBlock::duration_ms).sum();
    if seg_sum != block_sum {
        return Err(format!(
            "total segment duration ({seg_sum}) != total block duration ({block_sum})"
        ));
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::privacy::Redacted;
    use crate::time::{MonoMs, UtcMs};

    fn sample_plans() -> Vec<Plan> {
        vec![
            Plan {
                id: "prod".to_string(),
                name: "个人产品".to_string(),
                description: "DriftGuard desktop app".to_string(),
                keywords: vec!["driftguard".to_string()],
                repos: vec!["Timanage".to_string()],
                domains: vec![],
                archived: false,
                daily_target_ms: None,
            },
            Plan {
                id: "interview".to_string(),
                name: "面试准备".to_string(),
                description: "算法刷题".to_string(),
                keywords: vec!["leetcode".to_string()],
                repos: vec![],
                domains: vec!["leetcode.cn".to_string()],
                archived: false,
                daily_target_ms: None,
            },
        ]
    }

    fn sample_rules() -> RulesConfig {
        RulesConfig::from_toml_str(include_str!("../../../configs/rules.toml")).unwrap()
    }

    fn mk_seg(start_s: u64, dur_s: u64, proc_name: &str, title: &str) -> Segment {
        let s_ms = start_s * 1000;
        let e_ms = (start_s + dur_s) * 1000;
        Segment {
            start_utc_ms: UtcMs(i64::try_from(s_ms).unwrap()),
            end_utc_ms: UtcMs(i64::try_from(e_ms).unwrap()),
            start_mono_ms: MonoMs(s_ms),
            end_mono_ms: MonoMs(e_ms),
            process_name: Some(proc_name.to_string()),
            title: Some(Redacted::new(title.to_string())),
            category: "未识别".to_string(),
            rule_id: None,
            is_blacklisted: false,
            is_idle: false,
        }
    }

    #[test]
    fn anti_slacking_splits_high_frequency_switches_but_absorbs_occasional_micro_interrupt() {
        let plans = sample_plans();
        let rules = sample_rules();
        let cache = RuleCache::new();
        let cfg = BlockConfig::default();

        // Case A: High-frequency switching — 10 x 20s WeChat inside 20m coding
        let mut high_freq = Vec::new();
        let mut t = 0_u64;
        for _ in 0..10 {
            high_freq.push(mk_seg(
                t,
                100,
                "code.exe",
                "main.rs - Timanage - Visual Studio Code",
            ));
            t += 100;
            high_freq.push(mk_seg(t, 20, "wechat.exe", "微信"));
            t += 20;
        }
        let blocks_hf =
            build_blocks_and_attributions(&high_freq, &plans, &[], &cache, &rules, &cfg);
        assert_eq!(blocks_hf.len(), 1);
        assert_eq!(blocks_hf[0].attributions.len(), 2);
        assert_eq!(blocks_hf[0].attributions[0].plan_id, "prod");
        assert_eq!(blocks_hf[0].attributions[0].duration_ms, 1_000_000);
        assert_eq!(blocks_hf[0].attributions[1].plan_id, "category:沟通协作");
        assert_eq!(blocks_hf[0].attributions[1].duration_ms, 200_000);
        assert_eq!(blocks_hf[0].interleave_summary[0].switch_count, 10);
        assert!(verify_ledger_invariants(&high_freq, &blocks_hf).is_ok());

        // Case B: Occasional single 20s WeChat inside 20m coding -> absorbed
        let occasional = vec![
            mk_seg(
                0,
                600,
                "code.exe",
                "main.rs - Timanage - Visual Studio Code",
            ),
            mk_seg(600, 20, "wechat.exe", "微信"),
            mk_seg(
                620,
                600,
                "code.exe",
                "lib.rs - Timanage - Visual Studio Code",
            ),
        ];
        let blocks_occ =
            build_blocks_and_attributions(&occasional, &plans, &[], &cache, &rules, &cfg);
        assert_eq!(blocks_occ.len(), 1);
        assert_eq!(blocks_occ[0].attributions.len(), 1);
        assert_eq!(blocks_occ[0].attributions[0].plan_id, "prod");
        assert_eq!(blocks_occ[0].attributions[0].duration_ms, 1_220_000);
        assert_eq!(blocks_occ[0].interleave_summary.len(), 1);
        assert_eq!(blocks_occ[0].interleave_summary[0].duration_ms, 20_000);
        assert!(verify_ledger_invariants(&occasional, &blocks_occ).is_ok());
    }

    #[test]
    fn mixed_block_splits_only_when_secondary_plan_meets_minimum_threshold() {
        let plans = sample_plans();
        let rules = sample_rules();
        let cache = RuleCache::new();
        let cfg = BlockConfig::default();

        // 20 min prod + 6 min interview (>= 5 min) -> 2 attributions totaling 26 min
        let split_segs = vec![
            mk_seg(
                0,
                1_200,
                "code.exe",
                "engine.rs - Timanage - Visual Studio Code",
            ),
            mk_seg(1_200, 360, "chrome.exe", "LeetCode 刷题 - Google Chrome"),
        ];
        let split_blocks =
            build_blocks_and_attributions(&split_segs, &plans, &[], &cache, &rules, &cfg);
        assert_eq!(split_blocks.len(), 1);
        assert_eq!(split_blocks[0].attributions.len(), 2);
        assert_eq!(split_blocks[0].duration_ms(), 1_560_000);
        assert!(verify_ledger_invariants(&split_segs, &split_blocks).is_ok());

        // 20 min prod + 3 min interview (< 5 min) -> absorbed into primary plan totaling 23 min
        let merged_segs = vec![
            mk_seg(
                0,
                1_200,
                "code.exe",
                "engine.rs - Timanage - Visual Studio Code",
            ),
            mk_seg(1_200, 180, "chrome.exe", "LeetCode 刷题 - Google Chrome"),
        ];
        let merged_blocks =
            build_blocks_and_attributions(&merged_segs, &plans, &[], &cache, &rules, &cfg);
        assert_eq!(merged_blocks.len(), 1);
        assert_eq!(merged_blocks[0].attributions.len(), 1);
        assert_eq!(merged_blocks[0].attributions[0].plan_id, "prod");
        assert_eq!(merged_blocks[0].attributions[0].duration_ms, 1_380_000);
        assert!(verify_ledger_invariants(&merged_segs, &merged_blocks).is_ok());
    }

    #[test]
    fn user_correction_overrides_auto_attribution_without_breaking_conservation() {
        let plans = sample_plans();
        let rules = sample_rules();
        let cache = RuleCache::new();
        let cfg = BlockConfig::default();

        let segs = vec![mk_seg(
            0,
            600,
            "code.exe",
            "engine.rs - Timanage - Visual Studio Code",
        )];
        let auto_blocks = build_blocks_and_attributions(&segs, &plans, &[], &cache, &rules, &cfg);
        let key = auto_blocks[0].block_key.clone();

        let corrected = apply_user_corrections(
            &auto_blocks,
            &[UserCorrection {
                block_key: key,
                plan_id: Some("interview".to_string()),
                created_utc_ms: UtcMs(999_000),
                note: Some("preparing live coding demo".to_string()),
            }],
        );
        assert_eq!(corrected[0].attributions.len(), 1);
        assert_eq!(corrected[0].attributions[0].plan_id, "interview");
        assert_eq!(
            corrected[0].attributions[0].status,
            AttributionStatus::Final
        );
        assert_eq!(
            corrected[0].attributions[0].source,
            AttributionSource::UserCorrection
        );
        assert_eq!(corrected[0].attributions[0].duration_ms, 600_000);
        assert!(verify_ledger_invariants(&segs, &corrected).is_ok());
    }
}

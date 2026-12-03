use crate::ledger_days;
use crate::settings::{load_dpapi_api_key, PrivacySettingsDto};
use crate::{emit_ledger_updated, DesktopState};
use chrono::{Local, NaiveDate};
use dg_core::{BuiltBlock, Plan, Segment, Todo};
use dg_llm::{
    select_escalation_queue, BudgetConfig, DailyBudgetUsage, LlmClient, LlmConfig, ModelEndpoint,
    OutboundPrivacyLevel,
};
use dg_storage::{NewOutboundLog, StoredAutoAttribution};
use dg_win::now_utc_and_mono;
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::time::Duration;
use tauri::{AppHandle, Manager};
use tracing::{info, warn};

const MAX_BATCH_BLOCKS: usize = 6;
const AI_WORKER_INTERVAL_SECS: u64 = 15 * 60;

pub fn parse_outbound_level(level: &str) -> OutboundPrivacyLevel {
    match level.trim() {
        "text_only" => OutboundPrivacyLevel::TextOnly,
        "allow_screenshots" => OutboundPrivacyLevel::AllowScreenshots,
        _ => OutboundPrivacyLevel::LocalOnly,
    }
}

pub fn build_llm_config(settings: &PrivacySettingsDto, data_dir: &Path) -> LlmConfig {
    let privacy_level = parse_outbound_level(&settings.outbound_level);
    let text_model = if !settings.text_model_base_url.trim().is_empty()
        && !settings.text_model_name.trim().is_empty()
    {
        let api_key = load_dpapi_api_key(data_dir, "text")
            .ok()
            .flatten()
            .unwrap_or_default();
        Some(ModelEndpoint {
            base_url: settings.text_model_base_url.trim().to_string(),
            model: settings.text_model_name.trim().to_string(),
            api_key,
        })
    } else {
        None
    };

    let vision_model = if !settings.vision_model_base_url.trim().is_empty()
        && !settings.vision_model_name.trim().is_empty()
    {
        let api_key = load_dpapi_api_key(data_dir, "vision")
            .ok()
            .flatten()
            .unwrap_or_default();
        Some(ModelEndpoint {
            base_url: settings.vision_model_base_url.trim().to_string(),
            model: settings.vision_model_name.trim().to_string(),
            api_key,
        })
    } else {
        None
    };

    LlmConfig {
        privacy_level,
        text_model,
        vision_model,
        timeout_secs: 30,
    }
}

pub fn build_block_prompt_summary(block: &BuiltBlock, segments: &[Segment]) -> String {
    let start = block.block.start_utc_ms.as_i64();
    let end = block.block.end_utc_ms.as_i64();
    let mut lines = Vec::new();
    lines.push(format!(
        "duration_min: {:.1}, segments: {}",
        (block.duration_ms() as f64) / 60_000.0,
        block.segment_count
    ));

    let mut seen = HashSet::new();
    for seg in segments {
        if seg.is_idle || seg.is_blacklisted {
            continue;
        }
        if seg.end_utc_ms.as_i64() <= start || seg.start_utc_ms.as_i64() >= end {
            continue;
        }
        let app = seg.process_name.as_deref().unwrap_or("unknown");
        let title = seg
            .title
            .as_ref()
            .map(|t| t.expose().trim())
            .filter(|t| !t.is_empty())
            .unwrap_or(&seg.category);
        let entry = format!("- {app}: {title}");
        if seen.insert(entry.clone()) {
            lines.push(entry);
            if lines.len() >= 12 {
                break;
            }
        }
    }

    if !block.interleave_summary.is_empty() {
        let tags: Vec<String> = block
            .interleave_summary
            .iter()
            .take(5)
            .map(|t| format!("{}({}x)", t.label, t.switch_count))
            .collect();
        lines.push(format!("interleaves: {}", tags.join(", ")));
    }

    lines.join("\n")
}

struct PendingAiJob {
    block_key: String,
    duration_ms: u64,
    prompt_summary: String,
}

/// Run one AI batch classification pass for `date`.
///
/// Returns the number of blocks newly classified and persisted into `auto_attribution`.
/// Strictly emits zero network requests when `outbound_level == "local_only"` or no
/// text model endpoint is configured.
pub async fn classify_blocks_for_date(
    state: &DesktopState,
    date: NaiveDate,
) -> Result<usize, String> {
    let settings = state.current_settings();
    let llm_cfg = build_llm_config(&settings, state.settings_dir());
    if llm_cfg.privacy_level == OutboundPrivacyLevel::LocalOnly || llm_cfg.text_model.is_none() {
        return Ok(0);
    }

    let client = LlmClient::new(llm_cfg.clone()).map_err(|e| format!("init llm client: {e}"))?;

    // Collect candidates under a short storage lock (never hold MutexGuard across `.await`).
    let (plans_raw, jobs): (Vec<Plan>, Vec<PendingAiJob>) = {
        let storage = state.lock_storage()?;
        let day_start = ledger_days::midnight(date)?;
        let day_end = ledger_days::midnight(date.succ_opt().ok_or("date overflow")?)?;
        let raw = storage
            .query_segments_between(day_start, day_end)
            .map_err(|e| e.to_string())?;
        let day = ledger_days::split_days(&raw, day_start.0, day_end.0)?
            .remove(&date)
            .unwrap_or_default();
        let plans_raw = storage
            .list_plans(false)
            .map_err(|e| format!("list plans: {e}"))?;
        let todos_raw = storage
            .list_todos()
            .map_err(|e| format!("list todos: {e}"))?;
        let rule_cache = storage
            .load_rule_cache()
            .map_err(|e| format!("load rule cache: {e}"))?;
        let corrections = storage
            .list_user_corrections()
            .map_err(|e| format!("list corrections: {e}"))?;
        let auto_attributions = storage
            .list_auto_attributions()
            .map_err(|e| format!("list auto attributions: {e}"))?;
        let outbound_logs = storage
            .query_outbound_logs_between(day_start, day_end)
            .map_err(|e| format!("query outbound logs: {e}"))?;

        let core_todos: Vec<Todo> = todos_raw
            .iter()
            .map(|t| Todo {
                id: t.id.clone(),
                title: t.title.clone(),
                due_date: t.due_date.clone(),
                plan_id: t.plan_id.clone(),
                completed: t.completed,
            })
            .collect();
        let inputs = ledger_days::AttributionInputs {
            plans: &plans_raw,
            todos: &core_todos,
            cache: &rule_cache,
            rules: &state.rules,
            corrections: &corrections,
            auto_attributions: &auto_attributions,
        };
        let settled = inputs.settle(&day);

        let existing_ai: HashSet<&str> = auto_attributions
            .iter()
            .map(|a| a.block_key.as_str())
            .collect();
        let eligible_blocks: Vec<BuiltBlock> = settled
            .iter()
            .filter(|b| !existing_ai.contains(b.block_key.as_str()))
            .cloned()
            .collect();

        let tokens_used: u64 = outbound_logs.iter().map(|r| r.tokens).sum();
        let usage = DailyBudgetUsage {
            date: date.format("%Y-%m-%d").to_string(),
            tokens_used,
            screenshots_used: 0,
        };
        let queue = select_escalation_queue(
            &eligible_blocks,
            &usage,
            &BudgetConfig::default(),
            llm_cfg.privacy_level,
        );

        let block_by_key: HashMap<&str, &BuiltBlock> = eligible_blocks
            .iter()
            .map(|b| (b.block_key.as_str(), b))
            .collect();
        let mut jobs = Vec::new();
        for cand in queue.into_iter().take(MAX_BATCH_BLOCKS) {
            if let Some(bb) = block_by_key.get(cand.block_key.as_str()) {
                let prompt_summary = build_block_prompt_summary(bb, &day.segments);
                jobs.push(PendingAiJob {
                    block_key: cand.block_key,
                    duration_ms: cand.duration_ms,
                    prompt_summary,
                });
            }
        }
        (plans_raw, jobs)
    };

    if jobs.is_empty() {
        return Ok(0);
    }

    let mut classified_count = 0usize;
    for job in jobs {
        let now_utc = now_utc_and_mono().0;
        let result = client
            .classify_text_block(&job.prompt_summary, &plans_raw, now_utc)
            .await;
        match result {
            Ok((cls_opt, audit_opt)) => {
                let mut storage = state.lock_storage()?;
                if let Some(audit) = audit_opt {
                    let _ = storage.append_outbound_log(&NewOutboundLog {
                        utc_ms: audit.utc_ms,
                        model: &audit.model,
                        mode: &audit.mode,
                        tokens: audit.tokens,
                        redacted_payload: &audit.redacted_payload,
                        result_summary: &audit.result_summary,
                        ok: audit.ok,
                    });
                }
                if let Some(cls) = cls_opt {
                    let status = if cls.confidence >= 0.75 {
                        "final"
                    } else {
                        "tentative"
                    };
                    let summary = if settings.ai_descriptions_enabled {
                        cls.summary
                    } else {
                        None
                    };
                    let row = StoredAutoAttribution {
                        block_key: job.block_key,
                        plan_id: cls.plan_id,
                        duration_ms: job.duration_ms,
                        status: status.to_string(),
                        source: "text_llm".to_string(),
                        confidence: cls.confidence,
                        evidence: cls.reason,
                        summary,
                    };
                    storage
                        .upsert_auto_attribution(&row)
                        .map_err(|e| format!("upsert auto attribution: {e}"))?;
                    classified_count += 1;
                }
            }
            Err(err) => {
                warn!(%err, block_key = %job.block_key, "AI classification failed for block");
            }
        }
    }

    Ok(classified_count)
}

/// Spawn the 15-minute background AI classification worker.
pub fn spawn_ai_worker(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut ticker = tokio::time::interval(Duration::from_secs(AI_WORKER_INTERVAL_SECS));
        // Skip immediate startup tick so launch remains snappy and local.
        ticker.tick().await;
        loop {
            ticker.tick().await;
            let st = app.state::<DesktopState>();
            let today = Local::now().date_naive();
            match classify_blocks_for_date(&st, today).await {
                Ok(n) if n > 0 => {
                    info!(classified = n, "background AI worker updated attributions");
                    emit_ledger_updated(&app);
                }
                Ok(_) => {}
                Err(err) => {
                    warn!(%err, "background AI worker pass failed");
                }
            }
        }
    });
}

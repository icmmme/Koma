use crate::settings::{load_dpapi_api_key, PrivacySettingsDto};
use dg_core::{BuiltBlock, Segment};
use dg_llm::{LlmConfig, ModelEndpoint, OutboundPrivacyLevel};
use std::path::Path;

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

    let mut seen = std::collections::HashSet::new();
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

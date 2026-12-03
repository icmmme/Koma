use crate::budget::OutboundPrivacyLevel;
use crate::sanitizer::sanitize_outbound_text;
use dg_core::{Plan, UtcMs};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use std::time::Duration;
use thiserror::Error;

const PROMPT_CLASSIFY_V1: &str = include_str!("../../../configs/prompts/classify_block_v1.md");

#[derive(Debug, Error)]
pub enum LlmError {
    #[error("http client error: {0}")]
    Http(#[from] reqwest::Error),
    #[error("api returned non-success status {status}: {body}")]
    ApiStatus { status: u16, body: String },
    #[error("failed to parse model JSON output: {0}")]
    InvalidModelOutput(String),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelEndpoint {
    pub base_url: String,
    pub model: String,
    pub api_key: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LlmConfig {
    pub privacy_level: OutboundPrivacyLevel,
    pub text_model: Option<ModelEndpoint>,
    pub vision_model: Option<ModelEndpoint>,
    pub timeout_secs: u64,
}

impl Default for LlmConfig {
    fn default() -> Self {
        Self {
            privacy_level: OutboundPrivacyLevel::TextOnly,
            text_model: None,
            vision_model: None,
            timeout_secs: 30,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BlockClassification {
    pub plan_id: String,
    pub confidence: f32,
    pub reason: String,
    pub suggested_cache_key: Option<String>,
    #[serde(default)]
    pub summary: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OutboundAuditRecord {
    pub utc_ms: UtcMs,
    pub model: String,
    pub mode: String,
    pub tokens: u64,
    pub redacted_payload: String,
    pub result_summary: String,
    pub ok: bool,
}

#[derive(Serialize)]
struct ChatCompletionReq<'a> {
    model: &'a str,
    temperature: f32,
    messages: Vec<ChatMessage<'a>>,
}

#[derive(Serialize)]
struct ChatMessage<'a> {
    role: &'a str,
    content: &'a str,
}

#[derive(Deserialize)]
struct ChatCompletionResp {
    choices: Vec<ChatChoice>,
    usage: Option<UsageResp>,
}

#[derive(Deserialize)]
struct ChatChoice {
    message: ChatChoiceMessage,
}

#[derive(Deserialize)]
struct ChatChoiceMessage {
    content: Option<String>,
}

#[derive(Deserialize)]
struct UsageResp {
    total_tokens: Option<u64>,
}

pub struct LlmClient {
    config: LlmConfig,
    http: Client,
}

impl LlmClient {
    pub fn new(config: LlmConfig) -> Result<Self, LlmError> {
        let timeout = Duration::from_secs(config.timeout_secs.max(1));
        let http = Client::builder().timeout(timeout).build()?;
        Ok(Self { config, http })
    }

    #[must_use]
    pub const fn config(&self) -> &LlmConfig {
        &self.config
    }

    /// Classify a single sanitized activity block summary via the configured OpenAI-compatible
    /// text endpoint. Gracefully returns `Ok((None, None))` in `LocalOnly` mode or when no
    /// text endpoint is configured.
    pub async fn classify_text_block(
        &self,
        block_summary: &str,
        plans: &[Plan],
        now_utc: UtcMs,
    ) -> Result<(Option<BlockClassification>, Option<OutboundAuditRecord>), LlmError> {
        if self.config.privacy_level == OutboundPrivacyLevel::LocalOnly {
            return Ok((None, None));
        }
        let Some(endpoint) = &self.config.text_model else {
            return Ok((None, None));
        };

        let sanitized_summary = sanitize_outbound_text(block_summary);
        let plans_json = serde_json::to_string(
            &plans
                .iter()
                .filter(|p| !p.archived)
                .map(|p| {
                    serde_json::json!({
                        "plan_id": p.id,
                        "name": p.name,
                        "description": sanitize_outbound_text(&p.description),
                        "keywords": p.keywords,
                    })
                })
                .collect::<Vec<_>>(),
        )
        .unwrap_or_else(|_| "[]".to_string());

        let user_content = format!("plans: {plans_json}\nactivity_block:\n{sanitized_summary}");

        let url = format!(
            "{}/chat/completions",
            endpoint.base_url.trim_end_matches('/')
        );
        let req_body = ChatCompletionReq {
            model: &endpoint.model,
            temperature: 0.1,
            messages: vec![
                ChatMessage {
                    role: "system",
                    content: PROMPT_CLASSIFY_V1,
                },
                ChatMessage {
                    role: "user",
                    content: &user_content,
                },
            ],
        };

        let mut req = self.http.post(url).json(&req_body);
        if !endpoint.api_key.trim().is_empty() {
            req = req.bearer_auth(endpoint.api_key.trim());
        }

        let resp = req.send().await?;
        let status = resp.status();
        let body_text = resp.text().await?;

        if !status.is_success() {
            let audit = OutboundAuditRecord {
                utc_ms: now_utc,
                model: endpoint.model.clone(),
                mode: "text".to_string(),
                tokens: 0,
                redacted_payload: sanitized_summary,
                result_summary: format!("HTTP {}", status.as_u16()),
                ok: false,
            };
            return Ok((None, Some(audit)));
        }

        let parsed_resp: ChatCompletionResp = serde_json::from_str(&body_text)
            .map_err(|e| LlmError::InvalidModelOutput(format!("response envelope: {e}")))?;
        let tokens = parsed_resp.usage.and_then(|u| u.total_tokens).unwrap_or(0);
        let content = parsed_resp
            .choices
            .into_iter()
            .next()
            .and_then(|c| c.message.content)
            .ok_or_else(|| LlmError::InvalidModelOutput("missing choice message content".into()))?;

        let classification = parse_classification_json(&content)?;
        let audit = OutboundAuditRecord {
            utc_ms: now_utc,
            model: endpoint.model.clone(),
            mode: "text".to_string(),
            tokens,
            redacted_payload: sanitized_summary,
            result_summary: format!(
                "{} ({:.2}): {}",
                classification.plan_id, classification.confidence, classification.reason
            ),
            ok: true,
        };

        Ok((Some(classification), Some(audit)))
    }
}

/// Parse strict `BlockClassification` JSON from raw text or a fenced ```json code block.
pub fn parse_classification_json(raw: &str) -> Result<BlockClassification, LlmError> {
    let trimmed = raw.trim();
    let json_slice = if let Some(start) = trimmed.find('{') {
        if let Some(end) = trimmed.rfind('}') {
            if end >= start {
                &trimmed[start..=end]
            } else {
                trimmed
            }
        } else {
            trimmed
        }
    } else {
        trimmed
    };

    let mut parsed: BlockClassification = serde_json::from_str(json_slice)
        .map_err(|e| LlmError::InvalidModelOutput(format!("classification JSON: {e}")))?;
    parsed.confidence = parsed.confidence.clamp(0.0, 1.0);
    parsed.summary = parsed
        .summary
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    Ok(parsed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn local_only_and_unconfigured_client_emit_zero_requests() {
        let client_local = LlmClient::new(LlmConfig {
            privacy_level: OutboundPrivacyLevel::LocalOnly,
            text_model: Some(ModelEndpoint {
                base_url: "http://127.0.0.1:9".to_string(),
                model: "mock".to_string(),
                api_key: "k".to_string(),
            }),
            vision_model: None,
            timeout_secs: 5,
        })
        .unwrap();
        let (cls, audit) = client_local
            .classify_text_block("test activity", &[], UtcMs(1000))
            .await
            .unwrap();
        assert!(cls.is_none());
        assert!(audit.is_none());

        let client_empty = LlmClient::new(LlmConfig::default()).unwrap();
        let (cls2, audit2) = client_empty
            .classify_text_block("test activity", &[], UtcMs(1000))
            .await
            .unwrap();
        assert!(cls2.is_none());
        assert!(audit2.is_none());
    }

    #[test]
    fn parses_plain_and_fenced_json_classifications() {
        let fenced = "Here is the result:\n```json\n{\"plan_id\":\"prod\",\"confidence\":0.91,\"reason\":\"docs.rs\",\"suggested_cache_key\":\"domain_path:docs.rs/rusqlite\"}\n```";
        let parsed = parse_classification_json(fenced).unwrap();
        assert_eq!(parsed.plan_id, "prod");
        assert!((parsed.confidence - 0.91).abs() < 1e-4);
        assert_eq!(
            parsed.suggested_cache_key.as_deref(),
            Some("domain_path:docs.rs/rusqlite")
        );
        assert_eq!(parsed.summary, None);

        let with_summary = r#"{"plan_id":"prod","confidence":0.88,"reason":"Timanage repo","suggested_cache_key":null,"summary":"编写 SQLite 迁移脚本与单元测试"}"#;
        let parsed_with_summary = parse_classification_json(with_summary).unwrap();
        assert_eq!(parsed_with_summary.plan_id, "prod");
        assert_eq!(
            parsed_with_summary.summary.as_deref(),
            Some("编写 SQLite 迁移脚本与单元测试")
        );

        let blank_summary = r#"{"plan_id":"other","confidence":0.5,"reason":"browsing","suggested_cache_key":null,"summary":"   "}"#;
        let parsed_blank = parse_classification_json(blank_summary).unwrap();
        assert_eq!(parsed_blank.summary, None);
    }
}

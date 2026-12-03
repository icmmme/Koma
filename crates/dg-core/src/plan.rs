use crate::model::AttributionSource;
use crate::time::UtcMs;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

const GENERIC_HOSTS: &[&str] = &[
    "chatgpt.com",
    "chat.openai.com",
    "google.com",
    "www.google.com",
    "bing.com",
    "www.bing.com",
    "baidu.com",
    "www.baidu.com",
    "github.com",
    "localhost",
    "127.0.0.1",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Plan {
    pub id: String,
    pub name: String,
    pub description: String,
    pub keywords: Vec<String>,
    pub repos: Vec<String>,
    pub domains: Vec<String>,
    pub archived: bool,
    #[serde(default)]
    pub daily_target_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Todo {
    pub id: String,
    pub title: String,
    pub due_date: Option<String>,
    pub plan_id: Option<String>,
    pub completed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UserCorrection {
    pub block_key: String,
    pub plan_id: Option<String>,
    pub created_utc_ms: UtcMs,
    pub note: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuleCacheStatus {
    Candidate,
    Active,
    Blacklisted,
}

impl RuleCacheStatus {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Candidate => "candidate",
            Self::Active => "active",
            Self::Blacklisted => "blacklisted",
        }
    }

    #[must_use]
    pub fn from_db_str(s: &str) -> Option<Self> {
        match s {
            "candidate" => Some(Self::Candidate),
            "active" => Some(Self::Active),
            "blacklisted" => Some(Self::Blacklisted),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuleCacheEntry {
    pub feature_key: String,
    pub plan_id: String,
    pub source: AttributionSource,
    pub hit_count: u32,
    pub status: RuleCacheStatus,
    pub updated_utc_ms: UtcMs,
}

/// Anti-pollution rule cache:
/// - Rejects overly broad generic domains (e.g. bare `chatgpt.com`, `google.com`, `github.com`).
/// - Requires high confidence (>= 0.85) and >= 2 repeated hits before promoting to `Active`
///   (unless explicitly triggered by `UserCorrection`).
/// - Blacklisted keys are never automatically reactivated.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuleCache {
    entries: BTreeMap<String, RuleCacheEntry>,
}

impl RuleCache {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    #[must_use]
    pub fn from_entries(entries: Vec<RuleCacheEntry>) -> Self {
        let mut map = BTreeMap::new();
        for entry in entries {
            map.insert(entry.feature_key.clone(), entry);
        }
        Self { entries: map }
    }

    pub fn entries(&self) -> impl Iterator<Item = &RuleCacheEntry> {
        self.entries.values()
    }

    #[must_use]
    pub fn get(&self, key: &str) -> Option<&RuleCacheEntry> {
        self.entries.get(key)
    }

    /// Check whether a feature key is specific enough to be safely cached.
    #[must_use]
    pub fn is_key_cacheable(key: &str) -> bool {
        let trimmed = key.trim();
        if trimmed.len() < 4 {
            return false;
        }
        if let Some(ws) = trimmed.strip_prefix("workspace:") {
            return !ws.trim().is_empty();
        }
        if let Some(host) = trimmed.strip_prefix("domain:") {
            let host_clean = strip_port(&host.to_lowercase());
            return !host_clean.is_empty() && !GENERIC_HOSTS.contains(&host_clean.as_str());
        }
        if let Some(rest) = trimmed.strip_prefix("domain_path:") {
            let (host_raw, path_raw) = match rest.split_once('/') {
                Some((h, p)) => (h, p),
                None => (rest, ""),
            };
            let host_clean = strip_port(&host_raw.to_lowercase());
            let segments: Vec<&str> = path_raw
                .split('/')
                .filter(|s| !s.trim().is_empty())
                .collect();
            if host_clean.is_empty() {
                return false;
            }
            if host_clean == "github.com" {
                return segments.len() >= 2;
            }
            if GENERIC_HOSTS.contains(&host_clean.as_str()) {
                if segments.is_empty() {
                    return false;
                }
                if matches!(segments[0], "search" | "s" | "chat") && segments.len() == 1 {
                    return false;
                }
                return true;
            }
            return true;
        }
        !GENERIC_HOSTS.contains(&trimmed.to_lowercase().as_str())
    }

    #[must_use]
    pub fn lookup_active(&self, key: &str) -> Option<&RuleCacheEntry> {
        let entry = self.entries.get(key)?;
        if entry.status == RuleCacheStatus::Active {
            Some(entry)
        } else {
            None
        }
    }

    pub fn record_observation(
        &mut self,
        key: &str,
        plan_id: &str,
        confidence: f32,
        source: AttributionSource,
        now_utc: UtcMs,
    ) -> Option<&RuleCacheEntry> {
        if !Self::is_key_cacheable(key) {
            return None;
        }

        if let Some(existing) = self.entries.get(key) {
            if existing.status == RuleCacheStatus::Blacklisted {
                return None;
            }
        }

        let is_correction = source == AttributionSource::UserCorrection;
        if !is_correction && confidence < 0.85 {
            return None;
        }

        let entry = self
            .entries
            .entry(key.to_string())
            .or_insert_with(|| RuleCacheEntry {
                feature_key: key.to_string(),
                plan_id: plan_id.to_string(),
                source,
                hit_count: 0,
                status: RuleCacheStatus::Candidate,
                updated_utc_ms: now_utc,
            });

        if is_correction {
            entry.plan_id = plan_id.to_string();
            entry.source = source;
            entry.hit_count = entry.hit_count.saturating_add(1);
            entry.status = RuleCacheStatus::Active;
            entry.updated_utc_ms = now_utc;
        } else if entry.plan_id == plan_id {
            entry.hit_count = entry.hit_count.saturating_add(1);
            entry.source = source;
            entry.updated_utc_ms = now_utc;
            if entry.hit_count >= 2 {
                entry.status = RuleCacheStatus::Active;
            }
        } else if entry.status == RuleCacheStatus::Candidate {
            entry.plan_id = plan_id.to_string();
            entry.source = source;
            entry.hit_count = 1;
            entry.updated_utc_ms = now_utc;
        }

        self.entries.get(key)
    }

    pub fn blacklist_key(&mut self, key: &str, now_utc: UtcMs) -> &RuleCacheEntry {
        let entry = self
            .entries
            .entry(key.to_string())
            .or_insert_with(|| RuleCacheEntry {
                feature_key: key.to_string(),
                plan_id: String::new(),
                source: AttributionSource::UserCorrection,
                hit_count: 0,
                status: RuleCacheStatus::Blacklisted,
                updated_utc_ms: now_utc,
            });
        entry.status = RuleCacheStatus::Blacklisted;
        entry.updated_utc_ms = now_utc;
        entry
    }
}

fn strip_port(host: &str) -> String {
    host.split(':').next().unwrap_or(host).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rule_cache_prevents_pollution_and_enforces_blacklist() {
        assert!(!RuleCache::is_key_cacheable("chatgpt.com"));
        assert!(!RuleCache::is_key_cacheable("domain:chatgpt.com"));
        assert!(!RuleCache::is_key_cacheable("domain:google.com"));
        assert!(!RuleCache::is_key_cacheable(
            "domain_path:github.com/icmmme"
        ));
        assert!(RuleCache::is_key_cacheable(
            "domain_path:github.com/icmmme/Timanage"
        ));
        assert!(RuleCache::is_key_cacheable("workspace:driftguard"));

        let mut cache = RuleCache::new();
        // Generic domain rejected
        assert!(cache
            .record_observation(
                "domain:chatgpt.com",
                "plan_a",
                0.99,
                AttributionSource::TextLlm,
                UtcMs(1000)
            )
            .is_none());

        // Low confidence rejected
        let key = "domain_path:docs.rs/rusqlite";
        assert!(cache
            .record_observation(key, "plan_a", 0.70, AttributionSource::TextLlm, UtcMs(2000))
            .is_none());

        // First high-confidence hit -> Candidate (not active yet)
        let e1 = cache
            .record_observation(key, "plan_a", 0.90, AttributionSource::TextLlm, UtcMs(3000))
            .unwrap();
        assert_eq!(e1.status, RuleCacheStatus::Candidate);
        assert!(cache.lookup_active(key).is_none());

        // Second high-confidence hit -> Active
        let e2 = cache
            .record_observation(key, "plan_a", 0.88, AttributionSource::TextLlm, UtcMs(4000))
            .unwrap();
        assert_eq!(e2.status, RuleCacheStatus::Active);
        assert_eq!(cache.lookup_active(key).unwrap().plan_id, "plan_a");

        // Blacklisting blocks future automatic reactivation
        cache.blacklist_key(key, UtcMs(5000));
        assert!(cache.lookup_active(key).is_none());
        assert!(cache
            .record_observation(
                key,
                "plan_a",
                0.99,
                AttributionSource::UserCorrection,
                UtcMs(6000)
            )
            .is_none());
    }
}

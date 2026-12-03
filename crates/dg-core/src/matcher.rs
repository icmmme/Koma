use crate::adapter::ActivityContext;
use crate::model::AttributionSource;
use crate::plan::{Plan, RuleCache, Todo};
use crate::rules::{RulesConfig, CATEGORY_UNIDENTIFIED};
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MatchKind {
    Plan {
        plan_id: String,
        plan_name: String,
    },
    CategoryOnly {
        category: String,
        rule_id: Option<String>,
    },
    Unidentified,
}

#[derive(Debug, Clone, PartialEq)]
pub struct MatchDecision {
    pub kind: MatchKind,
    pub source: AttributionSource,
    pub confidence: f32,
    pub evidence: String,
}

impl MatchDecision {
    #[must_use]
    pub fn bucket_id(&self) -> String {
        match &self.kind {
            MatchKind::Plan { plan_id, .. } => format!("plan:{plan_id}"),
            MatchKind::CategoryOnly { category, .. } => format!("category:{category}"),
            MatchKind::Unidentified => format!("category:{CATEGORY_UNIDENTIFIED}"),
        }
    }

    #[must_use]
    pub fn display_label(&self) -> &str {
        match &self.kind {
            MatchKind::Plan { plan_name, .. } => plan_name.as_str(),
            MatchKind::CategoryOnly { category, .. } => category.as_str(),
            MatchKind::Unidentified => CATEGORY_UNIDENTIFIED,
        }
    }

    #[must_use]
    pub const fn is_plan(&self) -> bool {
        matches!(self.kind, MatchKind::Plan { .. })
    }
}

/// Zero-dependency mixed Chinese/English tokenizer.
///
/// - Lowercased ASCII alphanumeric words.
/// - Single CJK characters plus adjacent CJK bigrams for Chinese phrase matching.
#[must_use]
pub fn tokenize(text: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut ascii_buf = String::new();
    let mut cjk_run: Vec<char> = Vec::new();

    for ch in text.chars() {
        if ch.is_ascii_alphanumeric() {
            flush_cjk(&mut cjk_run, &mut tokens);
            ascii_buf.push(ch.to_ascii_lowercase());
        } else if is_cjk(ch) {
            flush_ascii(&mut ascii_buf, &mut tokens);
            cjk_run.push(ch);
        } else {
            flush_ascii(&mut ascii_buf, &mut tokens);
            flush_cjk(&mut cjk_run, &mut tokens);
        }
    }
    flush_ascii(&mut ascii_buf, &mut tokens);
    flush_cjk(&mut cjk_run, &mut tokens);
    tokens
}

fn is_cjk(ch: char) -> bool {
    matches!(ch, '\u{4E00}'..='\u{9FFF}' | '\u{3400}'..='\u{4DBF}')
}

fn flush_ascii(buf: &mut String, out: &mut Vec<String>) {
    if !buf.is_empty() {
        out.push(std::mem::take(buf));
    }
}

fn flush_cjk(run: &mut Vec<char>, out: &mut Vec<String>) {
    if run.is_empty() {
        return;
    }
    for &ch in run.iter() {
        out.push(ch.to_string());
    }
    for pair in run.windows(2) {
        let mut bi = String::with_capacity(8);
        bi.push(pair[0]);
        bi.push(pair[1]);
        out.push(bi);
    }
    run.clear();
}

/// Classify a single `ActivityContext` using the tiered Read-Layer pipeline:
/// 1. Exact plan repo / domain rules
/// 2. Anti-pollution active `RuleCache`
/// 3. Zero-dependency BM25 lexical matching across plans & linked todos
/// 4. Generic application rules (`RulesConfig`) or `Unidentified`
#[must_use]
pub fn classify_activity(
    ctx: &ActivityContext,
    plans: &[Plan],
    todos: &[Todo],
    cache: &RuleCache,
    rules: &RulesConfig,
) -> MatchDecision {
    let active_plans: Vec<&Plan> = plans.iter().filter(|p| !p.archived).collect();

    // 1. Exact repo/workspace or domain match against active plans
    if let Some(ws) = &ctx.workspace_or_project {
        let ws_lower = ws.to_lowercase();
        for plan in &active_plans {
            if plan.repos.iter().any(|r| {
                let r_lower = r.to_lowercase();
                r_lower == ws_lower
                    || r_lower.ends_with(&format!("/{ws_lower}"))
                    || r_lower.ends_with(&format!("\\{ws_lower}"))
            }) {
                return MatchDecision {
                    kind: MatchKind::Plan {
                        plan_id: plan.id.clone(),
                        plan_name: plan.name.clone(),
                    },
                    source: AttributionSource::Rule,
                    confidence: 0.95,
                    evidence: format!("matched plan repo/workspace '{ws}'"),
                };
            }
        }
    }

    if let Some(domain) = &ctx.domain {
        let domain_lower = domain.to_lowercase();
        let domain_and_path = ctx
            .url_path
            .as_ref()
            .map(|p| format!("{domain_lower}{}", p.to_lowercase()));
        for plan in &active_plans {
            for pat in &plan.domains {
                let pat_lower = pat.to_lowercase();
                let hit = pat_lower == domain_lower
                    || domain_lower.ends_with(&format!(".{pat_lower}"))
                    || domain_and_path
                        .as_ref()
                        .is_some_and(|dp| dp.starts_with(&pat_lower));
                if hit {
                    return MatchDecision {
                        kind: MatchKind::Plan {
                            plan_id: plan.id.clone(),
                            plan_name: plan.name.clone(),
                        },
                        source: AttributionSource::Rule,
                        confidence: 0.95,
                        evidence: format!("matched plan domain '{pat}'"),
                    };
                }
            }
        }
    }

    // 2. Active rule cache lookup
    if let Some(key) = ctx.feature_key() {
        if let Some(entry) = cache.lookup_active(&key) {
            if let Some(plan) = active_plans.iter().find(|p| p.id == entry.plan_id) {
                return MatchDecision {
                    kind: MatchKind::Plan {
                        plan_id: plan.id.clone(),
                        plan_name: plan.name.clone(),
                    },
                    source: AttributionSource::Cache,
                    confidence: 0.90,
                    evidence: format!("cache hit on '{key}'"),
                };
            }
        }
    }

    // 3. BM25 lexical matching over plans + incomplete linked todos
    if !active_plans.is_empty() {
        let query_tokens = tokenize(&ctx.searchable_text());
        if !query_tokens.is_empty() {
            if let Some((plan, confidence, score)) =
                bm25_best_plan(&query_tokens, &active_plans, todos)
            {
                return MatchDecision {
                    kind: MatchKind::Plan {
                        plan_id: plan.id.clone(),
                        plan_name: plan.name.clone(),
                    },
                    source: AttributionSource::LexicalMatch,
                    confidence,
                    evidence: format!("BM25 lexical match (score={score:.2})"),
                };
            }
        }
    }

    // 4. Generic application rules (objective software-type layer, separate from user plans)
    let title_str = ctx.raw_title.as_deref().unwrap_or("");
    if let Some(rule_match) = rules.match_rule(ctx.process_name.as_deref(), title_str) {
        let app_hint = ctx
            .process_name
            .as_deref()
            .map(|p| p.strip_suffix(".exe").unwrap_or(p))
            .unwrap_or(&rule_match.rule_id);
        let evidence = format!("{} · {}", rule_match.category, app_hint);
        return MatchDecision {
            kind: MatchKind::CategoryOnly {
                category: rule_match.category,
                rule_id: Some(rule_match.rule_id),
            },
            source: AttributionSource::Rule,
            confidence: 0.80,
            evidence,
        };
    }

    // 5. Fallback for niche apps with a known process name: group under "其他应用"
    // rather than nagging the user with "待归类", while keeping true unknowns honest.
    if let Some(proc_name) = ctx.process_name.as_deref().filter(|s| !s.trim().is_empty()) {
        let app = proc_name.strip_suffix(".exe").unwrap_or(proc_name);
        let evidence = match ctx.raw_title.as_deref().filter(|s| !s.trim().is_empty()) {
            Some(title) => {
                let short_title: String = title.chars().take(28).collect();
                format!("{app} · {short_title}")
            }
            None => format!("其他应用 · {app}"),
        };
        return MatchDecision {
            kind: MatchKind::CategoryOnly {
                category: "其他应用".to_string(),
                rule_id: None,
            },
            source: AttributionSource::Rule,
            confidence: 0.55,
            evidence,
        };
    }

    let fallback_evidence = ctx
        .raw_title
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(|t| t.chars().take(32).collect())
        .unwrap_or_else(|| "其他窗口片段".to_string());

    MatchDecision {
        kind: MatchKind::Unidentified,
        source: AttributionSource::Rule,
        confidence: 0.0,
        evidence: fallback_evidence,
    }
}

fn bm25_best_plan<'a>(
    query_tokens: &[String],
    plans: &[&'a Plan],
    todos: &[Todo],
) -> Option<(&'a Plan, f32, f32)> {
    let mut docs_tf: Vec<HashMap<String, usize>> = Vec::with_capacity(plans.len());
    let mut doc_lens: Vec<usize> = Vec::with_capacity(plans.len());
    let mut df: HashMap<String, usize> = HashMap::new();

    for plan in plans {
        let mut doc_text = String::new();
        // Weight plan name heavily (x3)
        for _ in 0..3 {
            doc_text.push_str(&plan.name);
            doc_text.push(' ');
        }
        doc_text.push_str(&plan.description);
        doc_text.push(' ');
        for kw in &plan.keywords {
            doc_text.push_str(kw);
            doc_text.push(' ');
            doc_text.push_str(kw);
            doc_text.push(' ');
        }
        for r in &plan.repos {
            doc_text.push_str(r);
            doc_text.push(' ');
        }
        for d in &plan.domains {
            doc_text.push_str(d);
            doc_text.push(' ');
        }
        for todo in todos {
            if !todo.completed && todo.plan_id.as_deref() == Some(plan.id.as_str()) {
                doc_text.push_str(&todo.title);
                doc_text.push(' ');
            }
        }

        let tokens = tokenize(&doc_text);
        doc_lens.push(tokens.len().max(1));

        let mut tf: HashMap<String, usize> = HashMap::new();
        let mut seen = HashSet::new();
        for t in tokens {
            *tf.entry(t.clone()).or_insert(0) += 1;
            if seen.insert(t.clone()) {
                *df.entry(t).or_insert(0) += 1;
            }
        }
        docs_tf.push(tf);
    }

    let n = plans.len() as f32;
    let avg_dl = (doc_lens.iter().sum::<usize>() as f32 / n).max(1.0);
    let unique_query: HashSet<&String> = query_tokens.iter().collect();

    let k1 = 1.5_f32;
    let b = 0.75_f32;

    let mut scored: Vec<(usize, f32)> = Vec::with_capacity(plans.len());
    for (idx, tf_map) in docs_tf.iter().enumerate() {
        let dl = doc_lens[idx] as f32;
        let mut score = 0.0_f32;
        for q in &unique_query {
            let tf = *tf_map.get(q.as_str()).unwrap_or(&0) as f32;
            if tf == 0.0 {
                continue;
            }
            let term_df = *df.get(q.as_str()).unwrap_or(&0) as f32;
            // Smoothed BM25+ IDF so small plan counts (N = 1 or 2) remain strictly positive.
            let idf = (1.0 + (n - term_df + 0.5) / (term_df + 0.5)).ln();
            let denom = tf + k1 * (1.0 - b + b * (dl / avg_dl));
            score += idf * (tf * (k1 + 1.0)) / denom;
        }
        scored.push((idx, score));
    }

    scored.sort_by(|a, b_item| b_item.1.total_cmp(&a.1));
    let (best_idx, best_score) = *scored.first()?;
    let second_score = scored.get(1).map_or(0.0, |x| x.1);

    let min_threshold = 1.2_f32;
    if best_score < min_threshold {
        return None;
    }
    if second_score > 0.0 && best_score < second_score * 1.15 && (best_score - second_score) < 0.4 {
        return None;
    }

    let confidence = (0.60 + ((best_score - min_threshold) / 8.0) * 0.25).clamp(0.60, 0.85);
    Some((plans[best_idx], confidence, best_score))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::adapter::extract_context;
    use crate::privacy::Redacted;

    #[test]
    fn bm25_matches_english_workspace_and_chinese_interview_titles() {
        let plans = vec![
            Plan {
                id: "p_prod".to_string(),
                name: "个人产品".to_string(),
                description: "DriftGuard desktop time ledger in Rust and Tauri".to_string(),
                keywords: vec![
                    "driftguard".to_string(),
                    "rust".to_string(),
                    "sqlite".to_string(),
                ],
                repos: vec!["Timanage".to_string()],
                domains: vec![],
                archived: false,
                daily_target_ms: None,
            },
            Plan {
                id: "p_interview".to_string(),
                name: "面试准备".to_string(),
                description: "算法刷题 八股文 系统设计 简历修改".to_string(),
                keywords: vec![
                    "面试".to_string(),
                    "刷题".to_string(),
                    "leetcode".to_string(),
                ],
                repos: vec![],
                domains: vec![],
                archived: false,
                daily_target_ms: None,
            },
        ];
        let cache = RuleCache::new();
        let rules = RulesConfig::default();

        // VS Code workspace matches plan repo directly
        let ctx_code = extract_context(
            Some("code.exe"),
            Some(&Redacted::new(
                "engine.rs - Timanage - Visual Studio Code".to_string(),
            )),
            None,
        );
        let d_code = classify_activity(&ctx_code, &plans, &[], &cache, &rules);
        assert_eq!(
            d_code.kind,
            MatchKind::Plan {
                plan_id: "p_prod".to_string(),
                plan_name: "个人产品".to_string(),
            }
        );
        assert_eq!(d_code.source, AttributionSource::Rule);

        // Chinese browser title matches interview plan via BM25
        let ctx_cn = extract_context(
            Some("chrome.exe"),
            Some(&Redacted::new(
                "后端面试八股文与系统设计刷题笔记 - Google Chrome".to_string(),
            )),
            None,
        );
        let d_cn = classify_activity(&ctx_cn, &plans, &[], &cache, &rules);
        assert_eq!(
            d_cn.kind,
            MatchKind::Plan {
                plan_id: "p_interview".to_string(),
                plan_name: "面试准备".to_string(),
            }
        );
        assert_eq!(d_cn.source, AttributionSource::LexicalMatch);
    }
}

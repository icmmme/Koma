//! Stage-0 headless CLI prototype and offline evaluation utility for DriftGuard.

#![forbid(unsafe_code)]

use anyhow::{bail, Context, Result};
use chrono::{DateTime, FixedOffset, Local, NaiveDate, Utc};
use clap::{Parser, Subcommand};
use dg_core::{
    apply_user_corrections, build_blocks_and_attributions, replay_raw_events, summarize_day,
    verify_ledger_invariants, AttributionSource, BlockConfig, BuiltBlock, CoreEngine, DailySummary,
    Plan, RulesConfig, SystemSignal, UtcMs,
};
use dg_llm::{
    select_escalation_queue, BudgetConfig, DailyBudgetUsage, LlmClient, LlmConfig, ModelEndpoint,
    OutboundPrivacyLevel,
};
use dg_runtime::{start_ext_server, IdleProbe, Runtime};
use dg_storage::{NewOutboundLog, OutboundLogRow, Storage};
use dg_win::{now_utc_and_mono, WinCollector, WinIdleProbe};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::mpsc;
use tracing::info;
use tracing_subscriber::EnvFilter;

const DEFAULT_RULES_TOML: &str = include_str!("../../../configs/rules.toml");

#[derive(Debug, Parser)]
#[command(
    name = "dg-cli",
    version,
    about = "DriftGuard Stage-0 headless collector & ledger CLI"
)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Debug, Subcommand)]
enum Commands {
    /// Run the Stage-0/1 headless Windows collector until Ctrl+C.
    Run {
        #[arg(long, default_value = "data/driftguard-stage0.db")]
        db: PathBuf,
        #[arg(long, default_value = "configs/rules.toml")]
        rules: PathBuf,
        /// Local port for optional browser extension (`0` disables the HTTP bridge).
        #[arg(long, default_value_t = 18765)]
        ext_port: u16,
    },
    /// Print the daily summary for a local date (defaults to today).
    Summary {
        #[arg(long, default_value = "data/driftguard-stage0.db")]
        db: PathBuf,
        #[arg(long)]
        date: Option<String>,
    },
    /// Export redacted segments as JSONL for offline replay and evaluation.
    ExportRedacted {
        #[arg(long, default_value = "data/driftguard-stage0.db")]
        db: PathBuf,
        #[arg(long)]
        out: PathBuf,
    },
    /// Manage long-term plans used for automatic attribution.
    Plan {
        #[command(subcommand)]
        action: PlanCommands,
    },
    /// Deterministically replay stored raw events into blocks, verify invariants, and inspect results.
    Replay {
        #[arg(long, default_value = "data/driftguard-stage0.db")]
        db: PathBuf,
        #[arg(long, default_value = "configs/rules.toml")]
        rules: PathBuf,
        #[arg(long)]
        date: Option<String>,
    },
    /// Run depth-layer batch LLM classification on uncertain blocks (respecting privacy & budget).
    Analyze {
        #[arg(long, default_value = "data/driftguard-stage0.db")]
        db: PathBuf,
        #[arg(long, default_value = "configs/rules.toml")]
        rules: PathBuf,
        #[arg(long)]
        date: Option<String>,
        #[arg(long, default_value = "local-only")]
        privacy: String,
        #[arg(long)]
        api_base: Option<String>,
        #[arg(long)]
        model: Option<String>,
        #[arg(long, default_value = "DRIFTGUARD_API_KEY")]
        api_key_env: String,
    },
    /// Inspect outbound LLM audit logs and daily budget usage ("what was sent today").
    Outbound {
        #[arg(long, default_value = "data/driftguard-stage0.db")]
        db: PathBuf,
        #[arg(long)]
        date: Option<String>,
    },
}

#[derive(Debug, Subcommand)]
enum PlanCommands {
    /// Add or update a long-term plan.
    Add {
        #[arg(long, default_value = "data/driftguard-stage0.db")]
        db: PathBuf,
        #[arg(long)]
        name: String,
        #[arg(long, default_value = "")]
        desc: String,
        #[arg(long, value_delimiter = ',')]
        keywords: Vec<String>,
        #[arg(long, value_delimiter = ',')]
        repos: Vec<String>,
        #[arg(long, value_delimiter = ',')]
        domains: Vec<String>,
    },
    /// List active long-term plans.
    List {
        #[arg(long, default_value = "data/driftguard-stage0.db")]
        db: PathBuf,
    },
}

#[tokio::main]
async fn main() -> Result<()> {
    init_tracing();
    let cli = Cli::parse();

    match cli.command {
        Commands::Run {
            db,
            rules,
            ext_port,
        } => cmd_run(&db, &rules, ext_port).await,
        Commands::Summary { db, date } => cmd_summary(&db, date.as_deref()),
        Commands::ExportRedacted { db, out } => cmd_export_redacted(&db, &out),
        Commands::Plan { action } => cmd_plan(action),
        Commands::Replay { db, rules, date } => cmd_replay(&db, &rules, date.as_deref()),
        Commands::Analyze {
            db,
            rules,
            date,
            privacy,
            api_base,
            model,
            api_key_env,
        } => {
            cmd_analyze(
                &db,
                &rules,
                date.as_deref(),
                &privacy,
                api_base,
                model,
                &api_key_env,
            )
            .await
        }
        Commands::Outbound { db, date } => cmd_outbound(&db, date.as_deref()),
    }
}

fn init_tracing() {
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_target(false)
        .init();
}

fn load_rules(path: &Path) -> Result<RulesConfig> {
    let toml_text = if path.exists() {
        fs::read_to_string(path)
            .with_context(|| format!("failed to read rules file: {}", path.display()))?
    } else {
        DEFAULT_RULES_TOML.to_string()
    };
    RulesConfig::from_toml_str(&toml_text).context("failed to parse rules config")
}

struct CliWinIdleProbe(WinIdleProbe);

impl IdleProbe for CliWinIdleProbe {
    fn probe(&self) -> (bool, bool) {
        self.0.probe()
    }
}

fn generate_session_token() -> String {
    let nanos = Utc::now().timestamp_nanos_opt().unwrap_or(0);
    let pid = std::process::id();
    let mut h: u64 = 0xcbf2_9ce4_8422_2325 ^ u64::from(pid);
    for b in nanos.to_le_bytes() {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    format!("dg_{h:016x}")
}

async fn cmd_run(db_path: &Path, rules_path: &Path, ext_port: u16) -> Result<()> {
    let rules = load_rules(rules_path)?;
    let storage = Storage::open(db_path)
        .with_context(|| format!("failed to open database: {}", db_path.display()))?;
    let engine = CoreEngine::new(rules);

    let (tx, rx) = mpsc::channel::<SystemSignal>(256);
    let collector = WinCollector::start(tx.clone()).context("failed to start WinCollector")?;

    let ext_server = if ext_port > 0 {
        let token = generate_session_token();
        let handle = start_ext_server(ext_port, token.clone(), tx.clone(), now_utc_and_mono)
            .await
            .with_context(|| {
                format!("failed to start extension HTTP bridge on 127.0.0.1:{ext_port}")
            })?;
        info!(addr = %handle.addr(), token = %token, "Browser extension HTTP bridge listening");
        Some(handle)
    } else {
        None
    };

    let shutdown_tx = tx.clone();
    tokio::spawn(async move {
        if tokio::signal::ctrl_c().await.is_ok() {
            let (utc_ms, mono_ms) = now_utc_and_mono();
            let _ = shutdown_tx
                .send(SystemSignal::Shutdown { utc_ms, mono_ms })
                .await;
        }
    });

    info!(db = %db_path.display(), "Stage-0/1 collector running (press Ctrl+C to stop)");
    let idle_probe = Arc::new(CliWinIdleProbe(WinIdleProbe::new()));
    let runtime_res = Runtime::with_idle_probe(engine, storage, idle_probe, tx)
        .run(rx)
        .await;
    if let Some(srv) = ext_server {
        srv.shutdown();
    }
    collector.shutdown();
    runtime_res.context("runtime exited with error")
}

fn cmd_summary(db_path: &Path, date_str: Option<&str>) -> Result<()> {
    let storage = Storage::open(db_path)
        .with_context(|| format!("failed to open database: {}", db_path.display()))?;

    let now_local = Local::now();
    let offset_secs = now_local.offset().local_minus_utc();
    let date = match date_str {
        Some(s) => NaiveDate::parse_from_str(s, "%Y-%m-%d")
            .with_context(|| format!("invalid date '{s}', expected YYYY-MM-DD"))?,
        None => now_local.date_naive(),
    };

    let (day_start, day_end) =
        UtcMs::local_day_bounds(date, offset_secs).context("failed to compute local day bounds")?;
    let segments = storage.query_segments_between(day_start, day_end)?;
    let summary = summarize_day(&segments, date, offset_secs).context("failed to summarize day")?;

    print_summary(&summary);
    Ok(())
}

fn cmd_export_redacted(db_path: &Path, out_path: &Path) -> Result<()> {
    let storage = Storage::open(db_path)
        .with_context(|| format!("failed to open database: {}", db_path.display()))?;
    let count = storage.export_redacted_jsonl(out_path)?;
    print_export_done(count, out_path);
    Ok(())
}

fn cmd_plan(action: PlanCommands) -> Result<()> {
    match action {
        PlanCommands::Add {
            db,
            name,
            desc,
            keywords,
            repos,
            domains,
        } => {
            let storage = Storage::open(&db)
                .with_context(|| format!("failed to open database: {}", db.display()))?;
            let id = format!("plan_{}", Utc::now().timestamp_millis());
            let plan = Plan {
                id,
                name,
                description: desc,
                keywords,
                repos,
                domains,
                archived: false,
                daily_target_ms: None,
            };
            storage.upsert_plan(&plan)?;
            print_plan_added(&plan);
        }
        PlanCommands::List { db } => {
            let storage = Storage::open(&db)
                .with_context(|| format!("failed to open database: {}", db.display()))?;
            let plans = storage.list_plans(false)?;
            print_plans(&plans);
        }
    }
    Ok(())
}

fn cmd_replay(db_path: &Path, rules_path: &Path, date_str: Option<&str>) -> Result<()> {
    let rules = load_rules(rules_path)?;
    let storage = Storage::open(db_path)
        .with_context(|| format!("failed to open database: {}", db_path.display()))?;

    let now_local = Local::now();
    let offset_secs = now_local.offset().local_minus_utc();
    let date = match date_str {
        Some(s) => NaiveDate::parse_from_str(s, "%Y-%m-%d")
            .with_context(|| format!("invalid date '{s}', expected YYYY-MM-DD"))?,
        None => now_local.date_naive(),
    };
    let (day_start, day_end) =
        UtcMs::local_day_bounds(date, offset_secs).context("failed to compute local day bounds")?;

    let events = storage.query_raw_events_between(UtcMs::new(i64::MIN), day_end)?;
    let all_segments = replay_raw_events(&events, rules.clone());
    let day_segments: Vec<_> = all_segments
        .into_iter()
        .filter(|s| s.end_utc_ms > day_start && s.start_utc_ms < day_end)
        .collect();

    let plans = storage.list_plans(false)?;
    let cache = storage.load_rule_cache()?;
    let corrections = storage.list_user_corrections()?;

    let auto_blocks = build_blocks_and_attributions(
        &day_segments,
        &plans,
        &[],
        &cache,
        &rules,
        &BlockConfig::default(),
    );
    let final_blocks = apply_user_corrections(&auto_blocks, &corrections);

    if let Err(err) = verify_ledger_invariants(&day_segments, &final_blocks) {
        bail!("ledger invariant verification failed: {err}");
    }

    let summary =
        summarize_day(&day_segments, date, offset_secs).context("failed to summarize day")?;
    print_replay_report(&plans, &final_blocks, &summary, offset_secs);
    Ok(())
}

fn format_duration(ms: u64) -> String {
    let total_secs = ms / 1000;
    let hours = total_secs / 3600;
    let mins = (total_secs % 3600) / 60;
    let secs = total_secs % 60;
    if hours > 0 {
        format!("{hours}h {mins:02}m {secs:02}s")
    } else if mins > 0 {
        format!("{mins}m {secs:02}s")
    } else {
        format!("{secs}s")
    }
}

#[allow(clippy::print_stdout)]
fn print_summary(summary: &DailySummary) {
    println!("=== DriftGuard Daily Summary ({}) ===", summary.date);
    println!("Total PC time      : {}", format_duration(summary.total_ms));
    println!(
        "Identified (rules) : {}",
        format_duration(summary.identified_ms)
    );
    let unid_pct = if summary.total_ms > 0 {
        (summary.unidentified_ms as f64 / summary.total_ms as f64) * 100.0
    } else {
        0.0
    };
    println!(
        "Unidentified       : {} ({unid_pct:.1}%)",
        format_duration(summary.unidentified_ms)
    );
    println!(
        "Blacklisted (time) : {}",
        format_duration(summary.blacklisted_ms)
    );
    println!(
        "Possible idle      : {}",
        format_duration(summary.possible_idle_ms)
    );

    if !summary.by_category.is_empty() {
        println!("\n-- By Category --");
        for (cat, ms) in &summary.by_category {
            println!("  {cat:<24} {}", format_duration(*ms));
        }
    }

    if !summary.by_process.is_empty() {
        println!("\n-- Top Processes --");
        let mut procs: Vec<_> = summary.by_process.iter().collect();
        procs.sort_by(|a, b| b.1.cmp(a.1));
        for (proc_name, ms) in procs.into_iter().take(10) {
            println!("  {proc_name:<24} {}", format_duration(*ms));
        }
    }
}

#[allow(clippy::print_stdout)]
fn print_export_done(count: usize, out_path: &Path) {
    println!(
        "Exported {count} redacted segments to {}",
        out_path.display()
    );
}

#[allow(clippy::print_stdout)]
fn print_plan_added(plan: &Plan) {
    println!("Saved plan [{}] '{}'", plan.id, plan.name);
}

#[allow(clippy::print_stdout)]
fn print_plans(plans: &[Plan]) {
    if plans.is_empty() {
        println!("No active plans configured.");
        return;
    }
    println!("=== Active Plans ({}) ===", plans.len());
    for p in plans {
        println!(
            "- {} [{}] | repos: {:?} | domains: {:?} | keywords: {:?}",
            p.name, p.id, p.repos, p.domains, p.keywords
        );
    }
}

fn format_local_hms(utc_ms: UtcMs, offset_secs: i32) -> String {
    let Some(offset) = FixedOffset::east_opt(offset_secs) else {
        return utc_ms.as_i64().to_string();
    };
    let Some(dt) = DateTime::from_timestamp_millis(utc_ms.as_i64()) else {
        return utc_ms.as_i64().to_string();
    };
    dt.with_timezone(&offset).format("%H:%M:%S").to_string()
}

#[allow(clippy::print_stdout)]
fn print_replay_report(
    plans: &[Plan],
    blocks: &[BuiltBlock],
    summary: &DailySummary,
    offset_secs: i32,
) {
    let plan_names: BTreeMap<&str, &str> = plans
        .iter()
        .map(|p| (p.id.as_str(), p.name.as_str()))
        .collect();

    println!("=== DriftGuard Replay Report ({}) ===", summary.date);
    println!("Ledger Invariants: PASS (non-overlapping segments, exact block attribution sum, total conservation)");
    println!("\n-- Activity Blocks ({}) --", blocks.len());

    let mut by_plan_ms: BTreeMap<String, u64> = BTreeMap::new();

    for bb in blocks {
        let start_hms = format_local_hms(bb.block.start_utc_ms, offset_secs);
        let end_hms = format_local_hms(bb.block.end_utc_ms, offset_secs);
        let dur_str = format_duration(bb.duration_ms());

        let attr_parts: Vec<String> = bb
            .attributions
            .iter()
            .map(|a| {
                let display = plan_names
                    .get(a.plan_id.as_str())
                    .copied()
                    .unwrap_or(&a.plan_id);
                *by_plan_ms.entry(display.to_string()).or_insert(0) += a.duration_ms;
                format!(
                    "{display} {} ({:.0}%, {:?})",
                    format_duration(a.duration_ms),
                    a.confidence * 100.0,
                    a.source
                )
            })
            .collect();

        print!(
            "[{start_hms} - {end_hms}] ({dur_str}) | {}",
            attr_parts.join(" + ")
        );
        if !bb.interleave_summary.is_empty() {
            let tags: Vec<String> = bb
                .interleave_summary
                .iter()
                .map(|t| {
                    format!(
                        "{} {} ({}x)",
                        t.label,
                        format_duration(t.duration_ms),
                        t.switch_count
                    )
                })
                .collect();
            print!(" | 含穿插: {}", tags.join(", "));
        }
        println!();
    }

    if !by_plan_ms.is_empty() {
        println!("\n-- Settled Attribution Totals --");
        for (label, ms) in &by_plan_ms {
            println!("  {label:<28} {}", format_duration(*ms));
        }
    }

    println!();
    print_summary(summary);
}

fn parse_privacy_level(raw: &str) -> Result<OutboundPrivacyLevel> {
    match raw.trim().to_lowercase().as_str() {
        "local-only" | "local_only" => Ok(OutboundPrivacyLevel::LocalOnly),
        "text-only" | "text_only" => Ok(OutboundPrivacyLevel::TextOnly),
        "allow-screenshots" | "allow_screenshots" => Ok(OutboundPrivacyLevel::AllowScreenshots),
        other => bail!("invalid privacy level '{other}', expected local-only or text-only"),
    }
}

async fn cmd_analyze(
    db_path: &Path,
    rules_path: &Path,
    date_str: Option<&str>,
    privacy_str: &str,
    api_base: Option<String>,
    model: Option<String>,
    api_key_env: &str,
) -> Result<()> {
    let rules = load_rules(rules_path)?;
    let storage = Storage::open(db_path)
        .with_context(|| format!("failed to open database: {}", db_path.display()))?;
    let privacy_level = parse_privacy_level(privacy_str)?;

    let now_local = Local::now();
    let offset_secs = now_local.offset().local_minus_utc();
    let date = match date_str {
        Some(s) => NaiveDate::parse_from_str(s, "%Y-%m-%d")
            .with_context(|| format!("invalid date '{s}', expected YYYY-MM-DD"))?,
        None => now_local.date_naive(),
    };
    let date_key = date.format("%Y-%m-%d").to_string();
    let (day_start, day_end) =
        UtcMs::local_day_bounds(date, offset_secs).context("failed to compute local day bounds")?;

    let events = storage.query_raw_events_between(UtcMs::new(i64::MIN), day_end)?;
    let day_segments: Vec<_> = replay_raw_events(&events, rules.clone())
        .into_iter()
        .filter(|s| s.end_utc_ms > day_start && s.start_utc_ms < day_end)
        .collect();

    let plans = storage.list_plans(false)?;
    let mut cache = storage.load_rule_cache()?;
    let blocks = build_blocks_and_attributions(
        &day_segments,
        &plans,
        &[],
        &cache,
        &rules,
        &BlockConfig::default(),
    );

    let (tokens_used, screenshots_used) = storage.get_daily_budget_usage(&date_key)?;
    let budget_cfg = BudgetConfig::default();
    let usage = DailyBudgetUsage {
        date: date_key.clone(),
        tokens_used,
        screenshots_used,
    };

    let queue = select_escalation_queue(&blocks, &usage, &budget_cfg, privacy_level);
    let text_model = match (api_base, model) {
        (Some(base_url), Some(model_name)) => Some(ModelEndpoint {
            base_url,
            model: model_name,
            api_key: std::env::var(api_key_env).unwrap_or_default(),
        }),
        _ => None,
    };

    let llm = LlmClient::new(LlmConfig {
        privacy_level,
        text_model,
        vision_model: None,
        timeout_secs: 30,
    })?;

    let mut analyzed = 0_usize;
    let mut total_new_tokens = 0_u64;

    for cand in &queue {
        if usage.tokens_used.saturating_add(total_new_tokens) >= budget_cfg.max_daily_tokens {
            break;
        }
        let Some(bb) = blocks.iter().find(|b| b.block_key == cand.block_key) else {
            continue;
        };

        let block_procs: Vec<String> = day_segments
            .iter()
            .filter(|s| {
                s.start_utc_ms >= bb.block.start_utc_ms && s.end_utc_ms <= bb.block.end_utc_ms
            })
            .map(|s| {
                let p = s.process_name.as_deref().unwrap_or("unknown");
                let t = s.title.as_ref().map(|r| r.expose().as_str()).unwrap_or("");
                if t.is_empty() {
                    p.to_string()
                } else {
                    format!("{p}: {t}")
                }
            })
            .take(12)
            .collect();

        let summary_input = format!(
            "time={}..{}, duration={}, items=[{}]",
            format_local_hms(bb.block.start_utc_ms, offset_secs),
            format_local_hms(bb.block.end_utc_ms, offset_secs),
            format_duration(bb.duration_ms()),
            block_procs.join(" | ")
        );

        let now_utc = UtcMs::new(Utc::now().timestamp_millis());
        let (cls_opt, audit_opt) = llm
            .classify_text_block(&summary_input, &plans, now_utc)
            .await?;

        if let Some(audit) = audit_opt {
            storage.append_outbound_log(&NewOutboundLog {
                utc_ms: audit.utc_ms,
                model: &audit.model,
                mode: &audit.mode,
                tokens: audit.tokens,
                redacted_payload: &audit.redacted_payload,
                result_summary: &audit.result_summary,
                ok: audit.ok,
            })?;
            if audit.tokens > 0 {
                storage.add_daily_budget_usage(&date_key, audit.tokens, 0)?;
                total_new_tokens = total_new_tokens.saturating_add(audit.tokens);
            }
        }

        if let Some(cls) = cls_opt {
            analyzed = analyzed.saturating_add(1);
            if let Some(key) = &cls.suggested_cache_key {
                if let Some(updated) = cache.record_observation(
                    key,
                    &cls.plan_id,
                    cls.confidence,
                    AttributionSource::TextLlm,
                    now_utc,
                ) {
                    let cloned = updated.clone();
                    storage.upsert_rule_cache(&cloned)?;
                }
            }
        }
    }

    print_analyze_done(
        &date_key,
        queue.len(),
        analyzed,
        total_new_tokens,
        privacy_level,
    );
    Ok(())
}

fn cmd_outbound(db_path: &Path, date_str: Option<&str>) -> Result<()> {
    let storage = Storage::open(db_path)
        .with_context(|| format!("failed to open database: {}", db_path.display()))?;
    let now_local = Local::now();
    let offset_secs = now_local.offset().local_minus_utc();
    let date = match date_str {
        Some(s) => NaiveDate::parse_from_str(s, "%Y-%m-%d")
            .with_context(|| format!("invalid date '{s}', expected YYYY-MM-DD"))?,
        None => now_local.date_naive(),
    };
    let date_key = date.format("%Y-%m-%d").to_string();
    let (day_start, day_end) =
        UtcMs::local_day_bounds(date, offset_secs).context("failed to compute local day bounds")?;
    let logs = storage.query_outbound_logs_between(day_start, day_end)?;
    let (tokens_used, screenshots_used) = storage.get_daily_budget_usage(&date_key)?;
    print_outbound_logs(&date_key, &logs, tokens_used, screenshots_used, offset_secs);
    Ok(())
}

#[allow(clippy::print_stdout)]
fn print_analyze_done(
    date_key: &str,
    candidates: usize,
    analyzed: usize,
    tokens: u64,
    level: OutboundPrivacyLevel,
) {
    println!(
        "Analyze ({date_key}, privacy={level:?}): {candidates} candidate block(s), {analyzed} analyzed, {tokens} tokens used."
    );
}

#[allow(clippy::print_stdout)]
fn print_outbound_logs(
    date_key: &str,
    logs: &[OutboundLogRow],
    tokens_used: u64,
    screenshots_used: u32,
    offset_secs: i32,
) {
    println!(
        "=== Outbound Audit Logs ({date_key}) | tokens={tokens_used}/200000 screenshots={screenshots_used}/100 ==="
    );
    if logs.is_empty() {
        println!("No outbound requests recorded for {date_key}.");
        return;
    }
    for row in logs {
        let hms = format_local_hms(row.utc_ms, offset_secs);
        println!(
            "[{hms}] {} ({}) | {} tokens | {} | payload: {}",
            row.model, row.mode, row.tokens, row.result_summary, row.redacted_payload
        );
    }
}

use crate::AppSnapshotDto;
use chrono::{Local, TimeZone};
use std::fmt::Write as _;

fn format_hhmm(utc_ms: i64) -> String {
    Local
        .timestamp_millis_opt(utc_ms)
        .single()
        .map(|dt| dt.format("%H:%M").to_string())
        .unwrap_or_else(|| "--:--".to_string())
}

fn format_duration_human(ms: u64) -> String {
    let total_mins = ms / 60_000;
    let hours = total_mins / 60;
    let mins = total_mins % 60;
    if hours > 0 && mins > 0 {
        format!("{hours}h {mins}m")
    } else if hours > 0 {
        format!("{hours}h")
    } else if mins > 0 {
        format!("{mins}m")
    } else {
        let secs = ms / 1_000;
        format!("{secs}s")
    }
}

fn csv_escape(field: &str) -> String {
    if field.contains([',', '"', '\n', '\r']) {
        format!("\"{}\"", field.replace('"', "\"\""))
    } else {
        field.to_string()
    }
}

fn md_escape(field: &str) -> String {
    field.replace('|', "\\|").replace(['\r', '\n'], " ")
}

/// Export a day's snapshot into `"csv"` or `"markdown"` format.
///
/// Built directly from `AppSnapshotDto` (produced by `snapshot_for_date`) so every
/// duration and category total matches the desktop UI 100%.
pub fn export_snapshot(snapshot: &AppSnapshotDto, format: &str) -> Result<String, String> {
    match format.trim().to_ascii_lowercase().as_str() {
        "csv" => Ok(export_csv(snapshot)),
        "markdown" | "md" => Ok(export_markdown(snapshot)),
        other => Err(format!("unsupported export format: {other}")),
    }
}

fn export_csv(snapshot: &AppSnapshotDto) -> String {
    let mut out = String::from(
        "date,start_time,end_time,duration_ms,duration_min,plan_id,plan_name,status,source,summary,evidence\n",
    );
    let date = &snapshot.summary.date;

    for block in &snapshot.blocks {
        let start = format_hhmm(block.start_utc_ms);
        let end = format_hhmm(block.end_utc_ms);
        for attr in &block.attributions {
            let dur_min = (attr.duration_ms as f64) / 60_000.0;
            let summary = attr.summary.as_deref().unwrap_or("");
            let _ = writeln!(
                out,
                "{},{},{},{},{:.2},{},{},{},{},{},{}",
                csv_escape(date),
                csv_escape(&start),
                csv_escape(&end),
                attr.duration_ms,
                dur_min,
                csv_escape(&attr.plan_id),
                csv_escape(&attr.plan_name),
                csv_escape(&attr.status),
                csv_escape(&attr.source),
                csv_escape(summary),
                csv_escape(&attr.evidence),
            );
        }
    }
    out
}

fn export_markdown(snapshot: &AppSnapshotDto) -> String {
    let s = &snapshot.summary;
    let mut out = String::new();
    let _ = writeln!(out, "# Koma 日报 — {}\n", s.date);
    let _ = writeln!(out, "## 今日概览\n");
    let _ = writeln!(out, "- **总计活跃**: {}", format_duration_human(s.total_ms));
    let _ = writeln!(
        out,
        "- **已归类**: {}",
        format_duration_human(s.identified_ms)
    );
    let _ = writeln!(
        out,
        "- **待归类**: {}",
        format_duration_human(s.unidentified_ms)
    );
    if s.blacklisted_ms > 0 {
        let _ = writeln!(
            out,
            "- **仅计时（黑名单）**: {}",
            format_duration_human(s.blacklisted_ms)
        );
    }
    if s.possible_idle_ms > 0 {
        let _ = writeln!(
            out,
            "- **可能空闲**: {}",
            format_duration_human(s.possible_idle_ms)
        );
    }

    if !s.by_category.is_empty() {
        let _ = writeln!(out, "\n## 分类统计\n");
        let _ = writeln!(out, "| 分类 / 目标 | 时长 |");
        let _ = writeln!(out, "| --- | ---: |");
        let mut rows: Vec<(&String, &u64)> = s.by_category.iter().collect();
        rows.sort_by(|a, b| b.1.cmp(a.1).then_with(|| a.0.cmp(b.0)));
        for (name, ms) in rows {
            let _ = writeln!(
                out,
                "| {} | {} |",
                md_escape(name),
                format_duration_human(*ms)
            );
        }
    }

    let _ = writeln!(out, "\n## 时间轴明细\n");
    if snapshot.blocks.is_empty() {
        let _ = writeln!(out, "_当日暂无记录。_");
    } else {
        let _ = writeln!(out, "| 时段 | 归属 | 时长 | 说明 |");
        let _ = writeln!(out, "| --- | --- | ---: | --- |");
        for block in &snapshot.blocks {
            let range = format!(
                "{}–{}",
                format_hhmm(block.start_utc_ms),
                format_hhmm(block.end_utc_ms)
            );
            for attr in &block.attributions {
                let note = attr
                    .summary
                    .as_deref()
                    .filter(|v| !v.trim().is_empty())
                    .unwrap_or(&attr.evidence);
                let _ = writeln!(
                    out,
                    "| {} | {} | {} | {} |",
                    range,
                    md_escape(&attr.plan_name),
                    format_duration_human(attr.duration_ms),
                    md_escape(note),
                );
            }
        }
    }

    out
}

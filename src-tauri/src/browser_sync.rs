use super::{limited, CloudSegmentPayload, Page, Upload};
use dg_core::{RawEvent, RawEventKind, RulesConfig, UtcMs};
use serde::{Deserialize, Serialize};
use std::ops::Range;

#[derive(Serialize, Debug, Clone)]
struct Visit {
    event_type: String,
    browser: String,
    domain: String,
    title: String,
    media_playing: bool,
    start_utc_ms: i64,
    end_utc_ms: i64,
}

const HEARTBEAT_LIMIT_MS: i64 = 90_000;
const WINDOW_MS: i64 = 60 * 60_000;

// Chromium also reports intranet names outside the Collector's accepted DNS
// grammar. One such visit must not poison the entire pending activity batch.
fn valid_domain(host: &str) -> bool {
    if let Some(ip) = host.strip_prefix('[').and_then(|v| v.strip_suffix(']')) {
        return ip.parse::<std::net::Ipv6Addr>().is_ok();
    }
    host.len() <= 253
        && host.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'-')
        })
}

fn visits(
    raw: &[RawEvent],
    segments: &[CloudSegmentPayload],
    rules: &RulesConfig,
    titles: bool,
    window: Range<i64>,
) -> Vec<Visit> {
    let mut result = Vec::new();
    let mut active: Option<Visit> = None;
    for event in raw {
        match event.kind {
            RawEventKind::ForegroundChanged => {}
            RawEventKind::SessionLocked
            | RawEventKind::SessionUnlocked
            | RawEventKind::Shutdown => {
                if let Some(visit) = active.take() {
                    append_visit(&mut result, visit, event.utc_ms.0, segments, &window);
                }
                continue;
            }
            _ => continue,
        }
        let browser = event.process_name.as_deref().unwrap_or_default();
        let title = event.title.as_ref().map_or("", |t| t.expose().as_str());
        let extension = event
            .metadata_json
            .as_ref()
            .and_then(|m| serde_json::from_str::<serde_json::Value>(m.expose()).ok())
            .filter(|obj| obj["source"] == "browser_ext");
        let blocked = event.is_blacklisted || title == "[InPrivate]";
        // Native title changes neither replace the tab nor renew its heartbeat.
        if !blocked
            && extension.is_none()
            && active
                .as_ref()
                .is_some_and(|v| v.browser.eq_ignore_ascii_case(browser))
        {
            continue;
        }
        if let Some(visit) = active.take() {
            append_visit(&mut result, visit, event.utc_ms.0, segments, &window);
        }
        let Some(obj) = extension else { continue };
        if blocked
            || obj["sync_site"] != true
            || obj["event_type"] == "non_web_tab"
            || !matches!(browser, "chrome.exe" | "msedge.exe" | "ego.exe")
        {
            continue;
        }
        let Some(url) = obj["url"]
            .as_str()
            .and_then(|u| reqwest::Url::parse(u).ok())
        else {
            continue;
        };
        if !matches!(url.scheme(), "http" | "https") {
            continue;
        }
        let Some(domain) = url.host_str() else {
            continue;
        };
        let domain = domain.strip_suffix('.').unwrap_or(domain);
        if !valid_domain(domain)
            || rules.is_blacklisted(Some(browser), title)
            || rules.is_blacklisted(Some(browser), domain)
        {
            continue;
        }
        active = Some(Visit {
            event_type: limited(obj["event_type"].as_str().unwrap_or("browser_visit"), 64)
                .to_owned(),
            browser: browser.to_owned(),
            domain: domain.to_owned(),
            title: if titles {
                limited(title, 256).to_owned()
            } else {
                String::new()
            },
            media_playing: obj["media_playing"] == true,
            start_utc_ms: event.utc_ms.0,
            end_utc_ms: event.utc_ms.0.saturating_add(HEARTBEAT_LIMIT_MS),
        });
    }
    if let Some(visit) = active {
        append_visit(&mut result, visit, i64::MAX, segments, &window);
    }
    result
}

// A tab is context for an existing foreground segment, never additional app time.
fn append_visit(
    result: &mut Vec<Visit>,
    visit: Visit,
    boundary: i64,
    segments: &[CloudSegmentPayload],
    window: &Range<i64>,
) {
    let start = visit.start_utc_ms.max(window.start);
    let end = visit.end_utc_ms.min(boundary).min(window.end);
    if end <= start {
        return;
    }
    let first = segments.partition_point(|s| s.end_utc_ms <= start);
    for s in segments[first..]
        .iter()
        .take_while(|s| s.start_utc_ms < end)
    {
        if s.is_idle || s.is_blacklisted || !s.app_name.eq_ignore_ascii_case(&visit.browser) {
            continue;
        }
        let a = start.max(s.start_utc_ms);
        let b = end.min(s.end_utc_ms);
        if b <= a {
            continue;
        }
        if let Some(last) = result.last_mut() {
            if last.end_utc_ms == a
                && last.browser == visit.browser
                && last.domain == visit.domain
                && last.title == visit.title
                && last.media_playing == visit.media_playing
            {
                last.end_utc_ms = b;
                continue;
            }
        }
        result.push(Visit {
            start_utc_ms: a,
            end_utc_ms: b,
            ..visit.clone()
        });
    }
}

fn browser_time(s: &CloudSegmentPayload) -> bool {
    !s.is_idle
        && !s.is_blacklisted
        && ["msedge.exe", "chrome.exe", "ego.exe"]
            .iter()
            .any(|name| s.app_name.eq_ignore_ascii_case(name))
}

// Read only the pending portion of this page. The lookback recovers the active
// tab across an ACK or midnight, but never crosses the target's privacy boundary.
fn raw_start(from: i64, floor: i64) -> i64 {
    from.saturating_sub(HEARTBEAT_LIMIT_MS).max(floor)
}

pub(super) async fn upload(upload: &Upload<'_>, page: &Page, floor: i64) -> Result<(), String> {
    let segments = &page.segments;
    let mut from = page.browser_from;
    while let Some(first) = segments
        .iter()
        .find(|s| s.end_utc_ms > from && browser_time(s))
    {
        from = from.max(first.start_utc_ms);
        let boundary = from - from.rem_euclid(WINDOW_MS) + WINDOW_MS;
        let to = segments
            .iter()
            .rev()
            .find(|s| s.start_utc_ms < boundary && browser_time(s))
            .map_or(first.end_utc_ms, |s| s.end_utc_ms)
            .min(boundary);
        let raw = upload
            .state
            .lock_storage()?
            .query_raw_events_between(UtcMs(raw_start(from, floor)), UtcMs(to))
            .map_err(|e| e.to_string())?;
        let events = visits(
            &raw,
            segments,
            &upload.rules,
            upload.settings.cloud_include_titles,
            from..to,
        );
        for batch in events.chunks(super::MAX_SEGMENTS_PER_BATCH) {
            upload.check_settings()?;
            if upload.state.blacklist.borrow().force_all {
                // Leave the page pending instead of acknowledging unsent history.
                return Err("暗室模式下已暂停网站同步".into());
            }
            send_visits(
                upload.client,
                upload.base,
                upload.token,
                &upload.settings.cloud_device_id,
                batch,
            )
            .await?;
        }
        from = to;
    }
    Ok(())
}

#[derive(Serialize)]
struct VisitBatch<'a> {
    device_id: &'a str,
    events: &'a [Visit],
}

#[derive(Deserialize)]
struct VisitAck {
    ok: bool,
    accepted: usize,
}

async fn send_visits(
    client: &reqwest::Client,
    base: &str,
    token: &str,
    device: &str,
    events: &[Visit],
) -> Result<(), String> {
    let response = client
        .post(format!("{base}/v1/browser/events"))
        .bearer_auth(token)
        .json(&VisitBatch {
            device_id: device,
            events,
        })
        .send()
        .await
        .map_err(|e| format!("网站同步失败 {e}"))?;
    if !response.status().is_success() {
        return Err(format!("网站同步 HTTP {}", response.status()));
    }
    let ack: VisitAck = response
        .json()
        .await
        .map_err(|e| format!("网站同步确认失败 {e}"))?;
    if !ack.ok || ack.accepted != events.len() {
        return Err("云端未确认全部网站记录".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use dg_core::{MonoMs, Redacted};

    // Use a disposable Collector and Chromium profile only. Never use desktop credentials here.
    #[tokio::test]
    #[ignore = "run via browser-ext integration harness"]
    async fn browser_integration() -> Result<(), Box<dyn std::error::Error>> {
        let (tx, mut rx) = tokio::sync::mpsc::channel(32);
        let key = std::env::var("KOMA_TEST_KEY")?;
        let port = std::env::var("KOMA_TEST_PORT")?.parse::<u16>()?;
        let bridge =
            dg_runtime::start_ext_server(0, key.clone(), tx, dg_win::now_utc_and_mono).await?;
        std::fs::write(
            std::env::var("KOMA_TEST_READY")?,
            bridge.addr().port().to_string(),
        )?;
        let mut engine = dg_core::CoreEngine::new(RulesConfig::default());
        let mut raw = vec![];
        loop {
            let signal = tokio::time::timeout(std::time::Duration::from_secs(30), rx.recv())
                .await?
                .ok_or("no signal")?;
            for effect in engine.handle_signal(signal) {
                if let dg_core::SideEffect::PersistRawEvent(event) = effect {
                    raw.push(event);
                }
            }
            if raw.len() >= 2
                && raw
                    .last()
                    .and_then(|r| r.title.as_ref())
                    .is_some_and(|s| s.expose() == "Second")
            {
                break;
            }
        }
        let segments = [CloudSegmentPayload {
            start_utc_ms: raw[0].utc_ms.0,
            end_utc_ms: raw.last().ok_or("empty")?.utc_ms.0,
            app_name: "chrome.exe".into(),
            title: String::new(),
            category: String::new(),
            is_idle: false,
            is_blacklisted: false,
        }];
        let events = visits(&raw, &segments, &RulesConfig::default(), true, 0..i64::MAX);
        assert!(!events.is_empty());
        assert!(events.iter().all(|e| e.domain == "127.0.0.1"));
        let base = format!("http://127.0.0.1:{port}");
        let client = reqwest::Client::builder().no_proxy().build()?;
        send_visits(&client, &base, &key, "test-browser", &events).await?;
        bridge.shutdown();
        Ok(())
    }

    fn native(ms: i64, process: &str) -> RawEvent {
        RawEvent {
            utc_ms: UtcMs(ms),
            mono_ms: MonoMs(ms as _),
            kind: RawEventKind::ForegroundChanged,
            process_name: Some(process.into()),
            title: Some(Redacted::new("Test".into())),
            is_blacklisted: false,
            metadata_json: None,
        }
    }

    fn tab(ms: i64, kind: &str) -> RawEvent {
        let mut event = native(ms, "chrome.exe");
        event.metadata_json = Some(Redacted::new(
            serde_json::json!({
                "source":"browser_ext", "event_type":kind, "sync_site":true,
                "url":"https://example.org/x?q=1", "media_playing":true
            })
            .to_string(),
        ));
        event
    }

    fn segment(start: i64, end: i64) -> CloudSegmentPayload {
        CloudSegmentPayload {
            start_utc_ms: start,
            end_utc_ms: end,
            app_name: "chrome.exe".into(),
            title: String::new(),
            category: String::new(),
            is_idle: false,
            is_blacklisted: false,
        }
    }

    fn intervals(raw: &[RawEvent], segments: &[CloudSegmentPayload]) -> Vec<(i64, i64)> {
        visits(raw, segments, &RulesConfig::default(), true, 0..i64::MAX)
            .into_iter()
            .map(|v| (v.start_utc_ms, v.end_utc_ms))
            .collect()
    }

    #[test]
    fn native_title_changes_preserve_full_site_time() {
        let mut update = native(25_000, "Chrome.EXE");
        update.metadata_json = Some(Redacted::new(r#"{"source":"windows"}"#.into()));
        let mut next = tab(40_000, "title_changed");
        next.title = Some(Redacted::new("Second".into()));
        let raw = [
            tab(0, "navigation"),
            native(120, "chrome.exe"),
            update,
            next,
        ];
        assert_eq!(
            intervals(&raw, &[segment(0, 120), segment(120, 60_000)]),
            [(0, 40_000), (40_000, 60_000)]
        );
    }

    #[test]
    fn switching_apps_requires_a_new_extension_report() {
        let raw = [
            tab(0, "navigation"),
            native(5000, "Code.exe"),
            native(6000, "chrome.exe"),
        ];
        assert_eq!(intervals(&raw, &[segment(0, 10_000)]), [(0, 5000)]);
    }

    #[test]
    fn privacy_and_non_web_boundaries_end_the_site() {
        let mut private = native(5000, "chrome.exe");
        private.title = Some(Redacted::new("[InPrivate]".into()));
        let mut blocked = native(5000, "chrome.exe");
        blocked.is_blacklisted = true;
        let mut blocked_tab = tab(5000, "navigation");
        blocked_tab.is_blacklisted = true;
        let mut boundaries = vec![private, blocked, blocked_tab];
        for meta in [
            r#"{"source":"browser_ext","event_type":"non_web_tab","url":null,"sync_site":false}"#,
            r#"{"source":"browser_ext","url":"https://example.org","sync_site":false}"#,
            r#"{"source":"browser_ext","url":"https://example.org"}"#,
            r#"{"source":"browser_ext","url":"chrome://settings","sync_site":true}"#,
        ] {
            let mut event = native(5000, "chrome.exe");
            event.metadata_json = Some(Redacted::new(meta.into()));
            boundaries.push(event);
        }
        for stop in boundaries {
            assert_eq!(
                intervals(&[tab(0, "navigation"), stop], &[segment(0, 10_000)]),
                [(0, 5000)]
            );
        }
    }

    #[test]
    fn session_boundaries_end_the_site() {
        for kind in [
            RawEventKind::SessionLocked,
            RawEventKind::SessionUnlocked,
            RawEventKind::Shutdown,
        ] {
            let mut stop = native(5000, "chrome.exe");
            stop.kind = kind;
            assert_eq!(
                intervals(&[tab(0, "navigation"), stop], &[segment(0, 10_000)]),
                [(0, 5000)]
            );
        }
    }

    #[test]
    fn native_updates_do_not_extend_timeout_or_fill_gaps() {
        let raw = [
            tab(0, "navigation"),
            native(80_000, "chrome.exe"),
            tab(100_000, "foreground_check"),
        ];
        assert_eq!(
            intervals(&raw, &[segment(0, 220_000)]),
            [(0, 90_000), (100_000, 190_000)]
        );
    }

    #[test]
    fn minute_heartbeats_merge_without_double_counting() {
        let mut legacy = native(0, "chrome.exe");
        legacy.metadata_json = Some(Redacted::new(
            serde_json::json!({
                "source":"browser_ext", "event_type":"tab_activated", "sync_site":true,
                "url":"https://example.org", "media_playing":true,
                "tab_id":1, "window_id":2, "reported_at_utc_ms":4321,
            })
            .to_string(),
        ));
        let raw = [
            legacy,
            tab(60_000, "foreground_check"),
            tab(123_000, "foreground_check"),
        ];
        let out = visits(
            &raw,
            &[segment(0, 180_000)],
            &RulesConfig::default(),
            true,
            0..i64::MAX,
        );
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].event_type, "tab_activated");
        assert_eq!((out[0].start_utc_ms, out[0].end_utc_ms), (0, 180_000));
        let payload = serde_json::to_value(&out[0]).unwrap();
        for key in ["tab_id", "window_id", "reported_at_utc_ms"] {
            assert!(payload.get(key).is_none());
        }
    }

    #[test]
    fn pending_browser_time_uses_lookback_but_never_pre_target_context() {
        let records = [tab(1000, "navigation"), tab(6000, "foreground_check")];
        let segments = [segment(0, 10_000)];
        let pending = |floor| {
            let first = records.partition_point(|r| r.utc_ms.0 < raw_start(5_000, floor));
            visits(
                &records[first..],
                &segments,
                &RulesConfig::default(),
                true,
                5_000..8_000,
            )
            .into_iter()
            .map(|v| (v.start_utc_ms, v.end_utc_ms))
            .collect::<Vec<_>>()
        };
        assert_eq!(pending(0), [(5_000, 8_000)]);
        assert_eq!(pending(5_000), [(6_000, 8_000)]);
    }

    #[test]
    fn invalid_intranet_host_does_not_block_later_visits() {
        let mut invalid = tab(1_000, "navigation");
        invalid.metadata_json = Some(Redacted::new(
            serde_json::json!({
                "source":"browser_ext", "sync_site":true, "url":"https://my_server.local/"
            })
            .to_string(),
        ));
        let records = [invalid, tab(6_000, "navigation")];
        assert_eq!(
            intervals(&records, &[segment(1000, 10_000)]),
            [(6_000, 10_000)]
        );
        assert!(valid_domain("[::1]"));
    }
    #[test]
    fn site_intervals_require_consent_and_active_time() {
        let mut segments = [
            segment(2000, 3000),
            segment(3000, 4000),
            segment(4000, 5000),
            segment(5000, 6000),
            segment(6000, 7000),
        ];
        segments[1].is_idle = true;
        segments[2].is_blacklisted = true;
        segments[3].app_name = "msedge.exe".into();
        let raw = [tab(1000, "navigation")];
        assert_eq!(intervals(&raw, &segments), [(2000, 3000), (6000, 7000)]);
        let out = visits(&raw, &segments, &RulesConfig::default(), false, 0..i64::MAX);
        assert_eq!(out[0].domain, "example.org");
        assert!(out[0].title.is_empty() && out[0].media_playing);
    }
}

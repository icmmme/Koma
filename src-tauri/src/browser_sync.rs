use super::{CloudSegmentPayload, DesktopState, PrivacySettingsDto};
use dg_core::{RawEvent, RawEventKind, RulesConfig, UtcMs};
use serde::Serialize;

#[derive(Serialize, Debug)]
struct Visit {
    event_type: String,
    browser: String,
    tab_id: Option<i64>,
    window_id: Option<i64>,
    domain: String,
    title: String,
    media_playing: bool,
    start_utc_ms: i64,
    end_utc_ms: i64,
}

fn visits(
    raw: &[RawEvent],
    segments: &[CloudSegmentPayload],
    rules: &RulesConfig,
    titles: bool,
) -> Vec<Visit> {
    let mut result = Vec::new();
    let mut previous: Option<&RawEvent> = None;
    for next in raw {
        if !matches!(
            next.kind,
            RawEventKind::ForegroundChanged
                | RawEventKind::SessionLocked
                | RawEventKind::SessionUnlocked
                | RawEventKind::Shutdown
        ) {
            continue;
        }
        let prev = previous.take();
        if next.kind == RawEventKind::ForegroundChanged && !next.is_blacklisted {
            previous = Some(next);
        }
        let Some(event) = prev else { continue };
        let Some(meta) = &event.metadata_json else {
            continue;
        };
        let Ok(obj) = serde_json::from_str::<serde_json::Value>(meta.expose()) else {
            continue;
        };
        if obj["source"] != "browser_ext" || obj["sync_site"] != true {
            continue;
        }
        let browser = event.process_name.as_deref().unwrap_or_default();
        if !matches!(browser, "chrome.exe" | "msedge.exe" | "ego.exe") {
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
        let title = event
            .title
            .as_ref()
            .map(|t| t.expose().as_str())
            .unwrap_or_default();
        if rules.is_blacklisted(Some(browser), title) || rules.is_blacklisted(Some(browser), domain)
        {
            continue;
        }
        let start = event.utc_ms.0;
        let end = next.utc_ms.0.min(start.saturating_add(75_000));
        // A tab is context for an existing foreground segment, never additional app time.
        let first = segments.partition_point(|s| s.end_utc_ms <= start);
        for s in segments[first..]
            .iter()
            .take_while(|s| s.start_utc_ms < end)
        {
            if s.is_idle || s.is_blacklisted || !s.app_name.eq_ignore_ascii_case(browser) {
                continue;
            }
            let a = start.max(s.start_utc_ms);
            let b = end.min(s.end_utc_ms);
            if b <= a {
                continue;
            }
            result.push(Visit {
                event_type: obj["event_type"].as_str().unwrap_or("browser_visit").to_owned(),
                browser: browser.to_owned(),
                tab_id: obj["tab_id"].as_i64(),
                window_id: obj["window_id"].as_i64(),
                domain: domain.to_owned(),
                title: if titles {
                    title.chars().take(256).collect()
                } else {
                    String::new()
                },
                media_playing: obj["media_playing"] == true,
                start_utc_ms: a,
                end_utc_ms: b,
            });
        }
    }
    result
}

pub(super) async fn upload(
    client: &reqwest::Client,
    state: &DesktopState,
    settings: &PrivacySettingsDto,
    base: &str,
    token: &str,
    segments: &[CloudSegmentPayload],
    since: Option<i64>,
) -> Result<(), String> {
    let now = dg_win::now_utc_and_mono().0.as_i64();
    if state.darkroom_remaining_ms(now) > 0
        || !segments
            .iter()
            .any(|s| matches!(s.app_name.as_str(), "msedge.exe" | "chrome.exe" | "ego.exe"))
    {
        return Ok(());
    }
    let mut rules = state.rules.clone();
    rules.blacklist = settings.blacklist();
    let first = segments.first().map_or(now, |s| s.start_utc_ms);
    let from = since.map_or(first, |t| {
        first.max(t - super::INCREMENTAL_OVERLAP_MS - 75_000)
    });
    let raw = state
        .lock_storage()?
        .query_raw_events_between(UtcMs(from), UtcMs(now + 1))
        .map_err(|e| e.to_string())?;
    let events = visits(&raw, segments, &rules, settings.cloud_include_titles);
    send_visits(client, base, token, &settings.cloud_device_id, &events).await
}

async fn send_visits(
    client: &reqwest::Client,
    base: &str,
    token: &str,
    device: &str,
    events: &[Visit],
) -> Result<(), String> {
    for batch in events.chunks(200) {
        let response = client
            .post(format!("{base}/v1/browser/events"))
            .bearer_auth(token)
            .json(&serde_json::json!({"device_id":device,"events":batch}))
            .send()
            .await
            .map_err(|e| format!("网站同步失败 {e}"))?;
        if !response.status().is_success() {
            return Err(format!("网站同步 HTTP {}", response.status()));
        }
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
            plan_id: String::new(),
            plan_name: String::new(),
            is_idle: false,
            is_blacklisted: false,
        }];
        let events = visits(&raw, &segments, &RulesConfig::default(), true);
        assert!(!events.is_empty());
        assert!(events.iter().all(|e| e.domain == "127.0.0.1"));
        let base = format!("http://127.0.0.1:{port}");
        let client = reqwest::Client::builder().no_proxy().build()?;
        send_visits(&client, &base, &key, "test-browser", &events).await?;
        bridge.shutdown();
        Ok(())
    }

    #[test]
    fn site_intervals_require_consent_and_active_time() {
        let mut raw = vec![RawEvent {
            utc_ms: UtcMs(1000), mono_ms: MonoMs(1000),
            kind: RawEventKind::ForegroundChanged, process_name: Some("chrome.exe".into()),
            title: Some(Redacted::new("Test".into())), is_blacklisted:false,
            metadata_json:Some(Redacted::new(r#"{"source":"browser_ext","url":"https://example.org/x?q=1","sync_site":true,"media_playing":true}"#.into()))
        }];
        let mut stop = raw[0].clone();
        stop.kind = RawEventKind::SessionLocked;
        stop.utc_ms = UtcMs(100_000);
        raw.push(stop);
        let mut segments = [CloudSegmentPayload {
            start_utc_ms: 2000,
            end_utc_ms: 90000,
            app_name: "chrome.exe".into(),
            title: String::new(),
            category: String::new(),
            plan_id: String::new(),
            plan_name: String::new(),
            is_idle: false,
            is_blacklisted: false,
        }];
        let rules = RulesConfig::default();
        let out = visits(&raw, &segments, &rules, false);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].domain, "example.org");
        assert!(out[0].title.is_empty() && out[0].media_playing);
        assert_eq!((out[0].start_utc_ms, out[0].end_utc_ms), (2000, 76000));
        segments[0].is_idle = true;
        assert!(visits(&raw, &segments, &rules, true).is_empty());
        segments[0].is_idle = false;
        raw[0].is_blacklisted = true;
        assert!(visits(&raw, &segments, &rules, true).is_empty());
        raw[0].is_blacklisted = false;
        raw[0].metadata_json = Some(Redacted::new(
            r#"{"source":"browser_ext","url":"https://example.org"}"#.into(),
        ));
        assert!(visits(&raw, &segments, &rules, true).is_empty());
    }
}

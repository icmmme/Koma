use std::collections::VecDeque;
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};
use windows::core::VARIANT;
use windows::Win32::Foundation::RPC_E_CHANGED_MODE;
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
};
use windows::Win32::UI::Accessibility::{
    CUIAutomation, IUIAutomation, IUIAutomationElement, IUIAutomationValuePattern,
    TreeScope_Descendants, UIA_ControlTypePropertyId, UIA_DocumentControlTypeId,
    UIA_EditControlTypeId, UIA_GroupControlTypeId, UIA_HeaderControlTypeId,
    UIA_HeaderItemControlTypeId, UIA_PaneControlTypeId, UIA_TabItemControlTypeId,
    UIA_TextControlTypeId, UIA_TitleBarControlTypeId, UIA_ValuePatternId, UIA_WindowControlTypeId,
};
use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;

const MAX_TRAVERSED_NODES: usize = 48;
const MAX_TRAVERSAL_DEPTH: u8 = 4;
const MAX_CONTEXT_CHARS: usize = 120;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ProbeTarget {
    BrowserAddressBar,
    DesktopAppHeading,
}

fn classify_process(process_name: Option<&str>) -> Option<ProbeTarget> {
    let name = process_name?.trim();
    if name.eq_ignore_ascii_case("chrome.exe") || name.eq_ignore_ascii_case("msedge.exe") {
        Some(ProbeTarget::BrowserAddressBar)
    } else if name.eq_ignore_ascii_case("wechat.exe")
        || name.eq_ignore_ascii_case("weixin.exe")
        || name.eq_ignore_ascii_case("feishu.exe")
        || name.eq_ignore_ascii_case("lark.exe")
        || name.eq_ignore_ascii_case("slack.exe")
        || name.eq_ignore_ascii_case("notion.exe")
        || name.eq_ignore_ascii_case("discord.exe")
    {
        Some(ProbeTarget::DesktopAppHeading)
    } else {
        None
    }
}

/// Fallback browser address-bar reader via Windows UI Automation with strict timeout circuit-breaker.
///
/// Only runs for `chrome.exe` / `msedge.exe` when the optional browser extension is not installed.
/// Always degrades silently to `None` on timeout or UIA failure.
#[must_use]
pub fn probe_browser_url_with_timeout(
    process_name: Option<&str>,
    timeout: Duration,
) -> Option<String> {
    if classify_process(process_name) != Some(ProbeTarget::BrowserAddressBar) {
        return None;
    }

    probe_with_worker(timeout, read_browser_address_bar_uia)
}

/// Timeout-protected Windows UI Automation context probe for browsers and desktop collaboration apps.
///
/// - For `chrome.exe` / `msedge.exe`, reuses the address-bar URL probe.
/// - For desktop apps with vague window titles (`wechat.exe`, `weixin.exe`, `feishu.exe`, `lark.exe`,
///   `slack.exe`, `notion.exe`, `discord.exe`), performs a bounded shallow UIA traversal (<= 48 nodes)
///   to extract a concise document/channel/chat heading (trimmed, <= 120 chars).
/// - Always degrades silently to `None` on unsupported apps, timeout, or UIA failure.
#[must_use]
pub fn probe_app_context_with_timeout(
    process_name: Option<&str>,
    timeout: Duration,
) -> Option<String> {
    match classify_process(process_name)? {
        ProbeTarget::BrowserAddressBar => probe_with_worker(timeout, read_browser_address_bar_uia),
        ProbeTarget::DesktopAppHeading => {
            let deadline = Instant::now() + timeout;
            probe_with_worker(timeout, move || read_desktop_app_heading_uia(deadline))
        }
    }
}

fn probe_with_worker<F>(timeout: Duration, work: F) -> Option<String>
where
    F: FnOnce() -> Option<String> + Send + 'static,
{
    let (tx, rx) = mpsc::sync_channel::<Option<String>>(1);
    let spawn_res = thread::Builder::new()
        .name("dg-uia-probe".to_string())
        .spawn(move || {
            let _ = tx.send(work());
        });
    if spawn_res.is_err() {
        return None;
    }
    rx.recv_timeout(timeout).ok().flatten()
}

#[allow(unsafe_code)]
fn with_com_thread<F>(work: F) -> Option<String>
where
    F: FnOnce() -> Option<String>,
{
    // SAFETY: Initialize COM on this short-lived worker thread; uninitialize only if `Ok`.
    let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
    let should_uninit = hr.is_ok();
    if hr.is_err() && hr != RPC_E_CHANGED_MODE {
        return None;
    }

    let result = work();

    if should_uninit {
        // SAFETY: Paired with `CoInitializeEx` returning `Ok` above.
        unsafe { CoUninitialize() };
    }
    result
}

fn read_browser_address_bar_uia() -> Option<String> {
    with_com_thread(query_foreground_edit_url)
}

fn read_desktop_app_heading_uia(deadline: Instant) -> Option<String> {
    with_com_thread(|| query_foreground_app_heading(deadline))
}

#[allow(unsafe_code)]
fn query_foreground_edit_url() -> Option<String> {
    // SAFETY: `GetForegroundWindow` is thread-safe.
    let hwnd = unsafe { GetForegroundWindow() };
    if hwnd.is_invalid() {
        return None;
    }

    // SAFETY: Create UIAutomation root object on initialized COM thread.
    let uia: IUIAutomation =
        unsafe { CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER) }.ok()?;
    // SAFETY: Valid `uia` and `hwnd`.
    let root = unsafe { uia.ElementFromHandle(hwnd) }.ok()?;

    let edit_var = VARIANT::from(UIA_EditControlTypeId.0);
    // SAFETY: Create property condition for `Edit` controls.
    let cond = unsafe { uia.CreatePropertyCondition(UIA_ControlTypePropertyId, &edit_var) }.ok()?;
    // SAFETY: Find all Edit descendants within foreground browser window.
    let edits = unsafe { root.FindAll(TreeScope_Descendants, &cond) }.ok()?;
    // SAFETY: Valid `IUIAutomationElementArray`.
    let count = unsafe { edits.Length() }.ok()?;

    for idx in 0..count.min(16) {
        // SAFETY: Index `idx` is bounded by `0..count`.
        let Ok(el) = (unsafe { edits.GetElement(idx) }) else {
            continue;
        };
        // SAFETY: Request `ValuePattern` on Edit element.
        let Ok(val_pat) =
            (unsafe { el.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) })
        else {
            continue;
        };
        // SAFETY: Read current string value from ValuePattern.
        let Ok(bstr) = (unsafe { val_pat.CurrentValue() }) else {
            continue;
        };
        let text = bstr.to_string();
        let trimmed = text.trim();
        if looks_like_url(trimmed) {
            return Some(trimmed.to_string());
        }
    }
    None
}

#[allow(unsafe_code)]
fn query_foreground_app_heading(deadline: Instant) -> Option<String> {
    if Instant::now() >= deadline {
        return None;
    }

    // SAFETY: `GetForegroundWindow` is thread-safe.
    let hwnd = unsafe { GetForegroundWindow() };
    if hwnd.is_invalid() {
        return None;
    }

    // SAFETY: Create UIAutomation root object on initialized COM thread.
    let uia: IUIAutomation =
        unsafe { CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER) }.ok()?;
    // SAFETY: Valid `uia` and `hwnd`.
    let root = unsafe { uia.ElementFromHandle(hwnd) }.ok()?;
    // SAFETY: Valid `uia` instance on initialized COM thread.
    let walker = unsafe { uia.ControlViewWalker() }.ok()?;

    let mut queue: VecDeque<(IUIAutomationElement, u8)> =
        VecDeque::with_capacity(MAX_TRAVERSED_NODES);
    queue.push_back((root, 0));

    let mut visited: usize = 0;
    let mut fallback_candidate: Option<String> = None;

    while let Some((element, depth)) = queue.pop_front() {
        if visited >= MAX_TRAVERSED_NODES || Instant::now() >= deadline {
            break;
        }
        visited += 1;

        if depth > 0 {
            if let Some((is_primary, text)) = extract_element_heading(&element) {
                if is_primary {
                    return Some(text);
                }
                if fallback_candidate.is_none() {
                    fallback_candidate = Some(text);
                }
            }
        }

        if depth >= MAX_TRAVERSAL_DEPTH {
            continue;
        }

        // SAFETY: Valid `walker` and `element` on initialized COM thread.
        let Ok(mut child) = (unsafe { walker.GetFirstChildElement(&element) }) else {
            continue;
        };

        loop {
            if visited + queue.len() >= MAX_TRAVERSED_NODES || Instant::now() >= deadline {
                break;
            }
            let next_sibling = {
                // SAFETY: Valid `walker` and `child` on initialized COM thread.
                unsafe { walker.GetNextSiblingElement(&child) }.ok()
            };
            queue.push_back((child, depth + 1));
            match next_sibling {
                Some(sib) => child = sib,
                None => break,
            }
        }
    }

    fallback_candidate
}

#[allow(unsafe_code)]
fn extract_element_heading(element: &IUIAutomationElement) -> Option<(bool, String)> {
    // SAFETY: Valid `IUIAutomationElement` on initialized COM thread.
    let control_type = unsafe { element.CurrentControlType() }.ok()?;
    let is_primary = control_type == UIA_DocumentControlTypeId
        || control_type == UIA_HeaderControlTypeId
        || control_type == UIA_HeaderItemControlTypeId
        || control_type == UIA_TextControlTypeId;
    let is_secondary = control_type == UIA_TabItemControlTypeId
        || control_type == UIA_TitleBarControlTypeId
        || control_type == UIA_PaneControlTypeId
        || control_type == UIA_GroupControlTypeId
        || control_type == UIA_WindowControlTypeId;

    if !is_primary && !is_secondary {
        return None;
    }

    // SAFETY: Valid `IUIAutomationElement` on initialized COM thread.
    let raw_name = unsafe { element.CurrentName() }.ok()?.to_string();
    let cleaned = sanitize_heading(&raw_name)?;
    Some((is_primary, cleaned))
}

fn sanitize_heading(raw: &str) -> Option<String> {
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() < 2 {
        return None;
    }
    if is_generic_chrome_or_app_label(&collapsed) {
        return None;
    }
    let truncated: String = collapsed.chars().take(MAX_CONTEXT_CHARS).collect();
    let trimmed = truncated.trim();
    if trimmed.chars().count() < 2 {
        return None;
    }
    Some(trimmed.to_string())
}

fn is_generic_chrome_or_app_label(s: &str) -> bool {
    const GENERIC_LABELS: &[&str] = &[
        "minimize",
        "maximize",
        "close",
        "restore",
        "system",
        "search",
        "menu",
        "navigation",
        "back",
        "forward",
        "wechat",
        "weixin",
        "feishu",
        "lark",
        "slack",
        "notion",
        "discord",
        "最小化",
        "最大化",
        "关闭",
        "还原",
        "搜索",
        "微信",
        "飞书",
    ];
    GENERIC_LABELS
        .iter()
        .any(|label| s.eq_ignore_ascii_case(label))
}

fn looks_like_url(s: &str) -> bool {
    if s.is_empty() || s.contains(' ') {
        return false;
    }
    s.starts_with("http://")
        || s.starts_with("https://")
        || s.starts_with("localhost")
        || (s.contains('.') && !s.starts_with('.'))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn non_browser_process_returns_none_immediately() {
        assert_eq!(
            probe_browser_url_with_timeout(Some("code.exe"), Duration::from_millis(200)),
            None
        );
        assert_eq!(
            probe_browser_url_with_timeout(None, Duration::from_millis(200)),
            None
        );
        assert_eq!(
            probe_browser_url_with_timeout(Some("slack.exe"), Duration::from_millis(200)),
            None
        );
    }

    #[test]
    fn unsupported_app_context_returns_none_immediately() {
        assert_eq!(
            probe_app_context_with_timeout(Some("code.exe"), Duration::from_millis(200)),
            None
        );
        assert_eq!(
            probe_app_context_with_timeout(Some("notepad.exe"), Duration::from_millis(200)),
            None
        );
        assert_eq!(
            probe_app_context_with_timeout(Some(""), Duration::from_millis(200)),
            None
        );
        assert_eq!(
            probe_app_context_with_timeout(None, Duration::from_millis(200)),
            None
        );
    }

    #[test]
    fn classify_process_dispatches_supported_and_unsupported_apps() {
        for browser in ["chrome.exe", "msedge.exe", "CHROME.EXE", " MsEdge.exe "] {
            assert_eq!(
                classify_process(Some(browser)),
                Some(ProbeTarget::BrowserAddressBar)
            );
        }

        for app in [
            "wechat.exe",
            "weixin.exe",
            "feishu.exe",
            "lark.exe",
            "slack.exe",
            "notion.exe",
            "discord.exe",
            "WeChat.EXE",
            "Notion.exe",
        ] {
            assert_eq!(
                classify_process(Some(app)),
                Some(ProbeTarget::DesktopAppHeading)
            );
        }

        for unsupported in ["code.exe", "firefox.exe", "explorer.exe", ""] {
            assert_eq!(classify_process(Some(unsupported)), None);
        }
        assert_eq!(classify_process(None), None);
    }

    #[test]
    fn sanitize_heading_trims_truncates_and_filters_noise() {
        assert_eq!(sanitize_heading(""), None);
        assert_eq!(sanitize_heading("   \t\n  "), None);
        assert_eq!(sanitize_heading("x"), None);
        assert_eq!(sanitize_heading("Close"), None);
        assert_eq!(sanitize_heading("微信"), None);
        assert_eq!(sanitize_heading("Slack"), None);

        assert_eq!(
            sanitize_heading("  #engineering-alerts \n  Sprint 12  "),
            Some("#engineering-alerts Sprint 12".to_string())
        );
        assert_eq!(sanitize_heading("张三"), Some("张三".to_string()));

        let long_cjk = "架构评审".repeat(40);
        let sanitized = sanitize_heading(&long_cjk);
        assert!(sanitized.is_some());
        if let Some(s) = sanitized {
            assert_eq!(s.chars().count(), MAX_CONTEXT_CHARS);
        }
    }

    #[test]
    fn timeout_circuit_breaker_returns_none_promptly() {
        let start = Instant::now();
        let res = probe_with_worker(Duration::from_millis(40), || {
            thread::sleep(Duration::from_millis(300));
            Some("https://example.com".to_string())
        });
        assert_eq!(res, None);
        assert!(start.elapsed() < Duration::from_millis(200));
    }

    #[test]
    fn worker_returns_value_when_within_timeout() {
        let res = probe_with_worker(Duration::from_millis(200), || {
            Some("#design-review".to_string())
        });
        assert_eq!(res, Some("#design-review".to_string()));
    }
}

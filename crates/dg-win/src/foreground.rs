use dg_core::Redacted;
use std::path::Path;
use windows::core::PWSTR;
use windows::Win32::Foundation::{CloseHandle, HWND};
use windows::Win32::System::Threading::{
    GetCurrentProcessId, OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
    PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetForegroundWindow, GetWindowTextW, GetWindowThreadProcessId,
};

#[derive(Debug, Clone)]
pub struct ForegroundSnapshot {
    pub process_name: Option<String>,
    pub title: Redacted<String>,
    pub is_self: bool,
    pub is_lock_screen: bool,
}

/// Read the active foreground window's process basename and title.
///
/// Silently degrades `process_name` to `None` when UIPI blocks `OpenProcess`
/// (e.g. elevated administrator windows).
#[must_use]
#[allow(unsafe_code)]
pub fn read_foreground_snapshot() -> Option<ForegroundSnapshot> {
    // SAFETY: `GetForegroundWindow` is thread-safe and returns either a valid
    // window handle or a null `HWND` when no foreground window exists.
    let hwnd: HWND = unsafe { GetForegroundWindow() };
    if hwnd.is_invalid() {
        return None;
    }

    let mut pid: u32 = 0;
    // SAFETY: `hwnd` was checked non-null and `pid` is a valid writable `u32`.
    let _tid = unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };

    // SAFETY: `GetCurrentProcessId` takes no parameters and has no failure mode.
    let self_pid = unsafe { GetCurrentProcessId() };
    if pid != 0 && pid == self_pid {
        return Some(ForegroundSnapshot {
            process_name: None,
            title: Redacted::new(String::new()),
            is_self: true,
            is_lock_screen: false,
        });
    }

    let title_text = read_window_title(hwnd);
    let process_name = if pid == 0 {
        None
    } else {
        read_process_basename(pid)
    };

    let is_lock_screen = process_name.as_deref().is_some_and(|p| {
        p.eq_ignore_ascii_case("lockapp.exe") || p.eq_ignore_ascii_case("logonui.exe")
    });

    Some(ForegroundSnapshot {
        process_name,
        title: Redacted::new(title_text),
        is_self: false,
        is_lock_screen,
    })
}

#[allow(unsafe_code)]
fn read_window_title(hwnd: HWND) -> String {
    let mut buf = [0_u16; 512];
    // SAFETY: `hwnd` is non-null and `buf` is a valid stack buffer of 512 `u16`s.
    let len = unsafe { GetWindowTextW(hwnd, &mut buf) };
    if len <= 0 {
        return String::new();
    }
    let slice_len = usize::try_from(len).unwrap_or(0).min(buf.len());
    String::from_utf16_lossy(&buf[..slice_len])
}

#[allow(unsafe_code)]
fn read_process_basename(pid: u32) -> Option<String> {
    // SAFETY: `OpenProcess` with `PROCESS_QUERY_LIMITED_INFORMATION` is safe for any PID
    // and returns `Err` (e.g. `ERROR_ACCESS_DENIED` under UIPI) rather than UB.
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;

    let mut buf = [0_u16; 1024];
    let mut len = u32::try_from(buf.len()).unwrap_or(1024);
    // SAFETY: `handle` is a valid process handle and `buf` has length `len`.
    let res = unsafe {
        QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_WIN32,
            PWSTR(buf.as_mut_ptr()),
            &mut len,
        )
    };

    // SAFETY: `handle` was opened above and must be closed once after query.
    let _ = unsafe { CloseHandle(handle) };

    res.ok()?;
    let slice_len = usize::try_from(len).unwrap_or(0).min(buf.len());
    let full = String::from_utf16_lossy(&buf[..slice_len]);
    Path::new(&full)
        .file_name()
        .and_then(|n| n.to_str())
        .map(ToOwned::to_owned)
}

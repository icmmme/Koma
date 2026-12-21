// Always recheck focus after an asynchronous tab event. Background windows
// can have an active or audible tab even when a different app is in front.
let revision = 0;
let lastHandled = 0;

async function reportActiveTab(eventType = "foreground_check", tabId, windowId) {
  const id = ++revision;
  try {
    const { port, token, sync, ego } = await chrome.storage.local.get({ port: 18765, token: "", sync: false, ego: false });
    if (!token) return "已关闭上报";
    const win = await chrome.windows.getLastFocused({ populate: true });
    const tab = win.tabs?.find((item) => item.active);
    if (!win.focused || !tab || id <= lastHandled) return "等待浏览器窗口获得焦点";
    if ((tabId != null && tab.id !== tabId) || (windowId != null && win.id !== windowId)) return;
    lastHandled = id;
    const browser = ego ? "ego.exe" : navigator.userAgent.includes("Edg/") ? "msedge.exe" : "chrome.exe";
    const payload = {
      browser,
      incognito: Boolean(tab.incognito),
      tab_id: tab.id,
      window_id: tab.windowId,
      event_type: eventType,
      reported_at_utc_ms: Date.now(),
    };
    if (!tab.incognito) {
      if (!/^https?:\/\//i.test(tab.url || "")) {
        payload.event_type = "non_web_tab";
        payload.sync_site = false;
        payload.url = null;
      } else {
        // Do not send path, query, credentials or fragment to the local ledger.
        payload.url = new URL(tab.url).origin;
        payload.title = (tab.title || "").slice(0, 512);
        payload.sync_site = sync;
        payload.media_playing = Boolean(tab.audible);
      }
    }
    const response = await fetch(`http://127.0.0.1:${port}/v1/browser/event`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
    });
    return response.ok ? "已连接 Koma，当前标签页已上报" : "连接失败，HTTP " + response.status;
  } catch {
    return "无法连接，请检查 Koma 和端口";
  }
}

// Bound the recorded interval if a browser exits without a focus event.
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === "foreground") void reportActiveTab();
});
async function ensureAlarm() {
  if (!await chrome.alarms.get("foreground")) {
    await chrome.alarms.create("foreground", { periodInMinutes: 1 });
  }
}
void ensureAlarm();

chrome.runtime.onMessage.addListener((message, _sender, respond) => {
  if (message !== "report") return false;
  reportActiveTab().then(respond);
  return true;
});
chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  void reportActiveTab("tab_activated", tabId, windowId);
});
chrome.tabs.onUpdated.addListener((id, change, tab) => {
  if (!tab.active) return;
  if (change.url !== undefined) void reportActiveTab("navigation", id);
  else if (change.audible === true) void reportActiveTab("media_started", id);
  else if (change.audible === false) void reportActiveTab("media_stopped", id);
  else if (change.title !== undefined) void reportActiveTab("title_changed", id);
});
chrome.windows.onFocusChanged.addListener(windowId => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) {
    // Cancel pending focus checks without generating a desktop foreground event.
    lastHandled = revision;
    return;
  }
  void reportActiveTab("window_focused", undefined, windowId);
});

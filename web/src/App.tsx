import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react";
import { Copy, Minus, Square, X } from "lucide-react";
import { bridge } from "./api/bridge";
import { desktopApi, isTauriRuntime, tauriListen } from "./api/tauri";
import { JournalView, type JournalSection } from "./journal/JournalView";
import type { AppSnapshot } from "./types/ledger";

function getWindowKind(): "main" | "studio" {
  const params = new URLSearchParams(window.location.search);
  const w = params.get("window");
  if (w === "main") return "main";
  return "studio";
}

interface ToastState {
  message: string;
}

export function App() {
  const windowKind = getWindowKind();
  const [snapshot, setSnapshot] = useState<AppSnapshot | null>(null);
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const [activeNav, setActiveNav] = useState<JournalSection>(() => {
    const view = new URLSearchParams(window.location.search).get("view");
    return view === "monitor" || view === "ledger" ? "monitor" : "devices";
  });
  const [navOpen, setNavOpen] = useState(false);
  const [regionLabel, setRegionLabel] = useState<string>(() =>
    (Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai")
      .replaceAll("/", " / ")
      .replaceAll("_", " ")
  );
  const [isMaximized, setIsMaximized] = useState(false);
  const [toast, setToast] = useState<ToastState | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const selectedDateRef = useRef<string | null>(selectedDate);
  const mainRef = useRef<HTMLElement>(null);

  useEffect(() => {
    mainRef.current?.scrollTo(0, 0);
  }, [activeNav]);

  useEffect(() => {
    let active = true;
    const paramApi = new URLSearchParams(window.location.search).get("api")?.trim();
    const envApi = (
      import.meta as unknown as { env?: { VITE_CLOUD_API_URL?: string } }
    ).env?.VITE_CLOUD_API_URL?.trim();
    const base = (paramApi || envApi || "https://koma.3652424.xyz:8443").replace(/\/+$/, "");
    if (!base) return () => { active = false; };
    fetch(`${base}/api/public/geo`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { label?: string } | null) => {
        if (active && data?.label) setRegionLabel(data.label);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    selectedDateRef.current = selectedDate;
    void bridge.getSnapshot(selectedDate).then(setSnapshot);
  }, [selectedDate]);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let active = true;
    let unlisten: (() => void) | null = null;
    void tauriListen("ledger-updated", () => {
      if (!active) return;
      void bridge.getSnapshot(selectedDateRef.current).then(setSnapshot);
    }).then((fn) => {
      if (active) unlisten = fn;
      else fn();
    });
    const timer = window.setInterval(() => {
      void bridge.getSnapshot(selectedDateRef.current).then(setSnapshot);
    }, 30_000);
    return () => {
      active = false;
      unlisten?.();
      window.clearInterval(timer);
    };
  }, []);

  const showToast = useCallback((message: string) => {
    setToast({ message });
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, 4_500);
  }, []);

  const handleSelectDate = useCallback((nextDate: string | null) => {
    setSelectedDate(nextDate);
  }, []);

  useEffect(() => {
    if (!navOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setNavOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [navOpen]);

  if (!snapshot) {
    return <div className="loading-shell">正在加载 Koma…</div>;
  }

  const handleSelectNav = (nextNav: JournalSection) => {
    setActiveNav(nextNav);
    setNavOpen(false);
  };

  const handleTitleMouseDown = (e: MouseEvent<HTMLElement>) => {
    if (windowKind !== "main" || e.button !== 0) return;
    if ((e.target as HTMLElement).closest("button")) return;
    void desktopApi.startMainDrag();
  };

  const handleTitleDoubleClick = (e: MouseEvent<HTMLElement>) => {
    if (windowKind !== "main") return;
    if ((e.target as HTMLElement).closest("button")) return;
    void desktopApi.toggleMaximizeMain().then(setIsMaximized);
  };

  return (
    <div className="koma-frame journal-frame">
      {windowKind === "main" ? (
        <header
          className="koma-titlebar"
          onMouseDown={handleTitleMouseDown}
          onDoubleClick={handleTitleDoubleClick}
        >
          <span>Koma</span>
          <div className="koma-win-controls">
            <button
              type="button"
              className="koma-win-btn"
              aria-label="最小化"
              onClick={() => void desktopApi.minimizeMain()}
            >
              <Minus size={13} />
            </button>
            <button
              type="button"
              className="koma-win-btn"
              aria-label={isMaximized ? "还原" : "最大化"}
              onClick={() => void desktopApi.toggleMaximizeMain().then(setIsMaximized)}
            >
              {isMaximized ? <Copy size={11} /> : <Square size={11} />}
            </button>
            <button
              type="button"
              className="koma-win-btn close"
              aria-label="关闭主面板"
              onClick={() => void desktopApi.hideMain()}
            >
              <X size={13} />
            </button>
          </div>
        </header>
      ) : null}

      <div className={`app ${navOpen ? "nav-open" : ""}`}>
        <div className="drawer-backdrop" onClick={() => setNavOpen(false)} />

        <aside className="koma-sidebar" aria-label="侧边导航">
          <div className="brand-row">
            <button type="button" className="journal-brand" aria-label="Koma 首页" onClick={() => handleSelectNav("devices")}>
              <span>Koma</span><small>日々</small>
            </button>
            <p className="journal-brand-sub">A RECORD OF YOUR<br />DAYS</p>
          </div>

          <nav className="journal-nav" aria-label="主导航">
            {([
              ["devices", "我的设备"],
              ["monitor", "时间线"],
              ["health", "身体状态"],
              ["data", "数据保存"],
            ] as const).map(([id, label]) => {
              const active = activeNav === id;
              return (
                <button
                  type="button"
                  key={id}
                  aria-current={active ? "page" : undefined}
                  className={active ? "journal-nav-current" : ""}
                  onClick={() => handleSelectNav(id)}
                >
                  <span>{label}</span>
                </button>
              );
            })}
          </nav>

          <div className="sidebar-spacer" />

          <div className="journal-colophon">
            <p>一天一天，<br />留下自己的生活。</p>
            <span>{regionLabel}</span>
          </div>
        </aside>

        <main ref={mainRef} className="koma-main journal-main">
          <div className="canvas-inner">
            <JournalView
              snapshot={snapshot}
              section={activeNav}
              selectedDate={selectedDate}
              onDate={handleSelectDate}
              onOpenMenu={() => setNavOpen((value) => !value)}
              navOpen={navOpen}
              onNavigate={handleSelectNav}
              onSavePrivacy={(partial) => bridge.savePrivacySettings(partial).then(setSnapshot)}
              onSaveApiKey={(kind, apiKey) =>
                bridge.saveModelApiKey(kind, apiKey).then(setSnapshot)
              }
              onTriggerCloudSyncNow={() => bridge.triggerCloudSyncNow()}
              onOpenDataFolder={() => void bridge.openDataFolder()}
              onToast={showToast}
            />
          </div>
        </main>
      </div>

      {toast ? (
        <div className="toast" role="status" aria-live="polite">
          <span>{toast.message}</span>
          <button
            type="button"
            className="close"
            aria-label="关闭提示"
            onClick={() => setToast(null)}
          >
            ×
          </button>
        </div>
      ) : null}
    </div>
  );
}

import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react";
import { Copy, Minus, Square, X } from "lucide-react";
import { bridge } from "./api/bridge";
import { desktopApi, isTauriRuntime } from "./api/tauri";
import { JournalView, type JournalSection } from "./journal/JournalView";
import type { JournalStatus } from "./types/journal";

interface ToastState {
  message: string;
}

export function App() {
  const [snapshot, setSnapshot] = useState<JournalStatus | null>(null);
  const [readError, setReadError] = useState("");
  const requestId = useRef(0);
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const [activeNav, setActiveNav] = useState<JournalSection>(() => {
    const view = new URLSearchParams(window.location.search).get("view");
    return view === "monitor" ? "monitor" : "devices";
  });
  const [navOpen, setNavOpen] = useState(false);
  const [regionLabel] = useState(() =>
    (Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai")
      .replaceAll("/", " / ")
      .replaceAll("_", " ")
  );
  const [isMaximized, setIsMaximized] = useState(false);
  const [toast, setToast] = useState<ToastState | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const mainRef = useRef<HTMLElement>(null);

  useEffect(() => {
    mainRef.current?.scrollTo(0, 0);
  }, [activeNav]);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let active = true;
    const refresh = () => {
      if (!active || document.hidden) return;
      const id = ++requestId.current;
      void bridge.getJournalStatus().then((status) => {
        if (!active || id !== requestId.current) return;
        setSnapshot(status);
        setReadError("");
      }).catch((error: unknown) => {
        if (active && id === requestId.current) setReadError(String(error));
      });
    };
    refresh();
    document.addEventListener("visibilitychange", refresh);
    const timer = window.setInterval(refresh, 30_000);
    return () => {
      active = false;
      document.removeEventListener("visibilitychange", refresh);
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

  if (!isTauriRuntime()) {
    return <div className="loading-shell">请在 Koma Windows 客户端打开本机记录。开发 Web 版请运行 pnpm --dir web run dev:web。</div>;
  }
  if (!snapshot) {
    return <div className="loading-shell">{readError ? `无法读取本机记录，稍后将自动重试。${readError}` : "正在加载 Koma…"}</div>;
  }

  const handleSelectNav = (nextNav: JournalSection) => {
    setActiveNav(nextNav);
    setNavOpen(false);
  };

  const handleTitleMouseDown = (e: MouseEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest("button")) return;
    void desktopApi.startMainDrag();
  };

  const handleTitleDoubleClick = (e: MouseEvent<HTMLElement>) => {
    if ((e.target as HTMLElement).closest("button")) return;
    void desktopApi.toggleMaximizeMain().then(setIsMaximized);
  };

  return (
    <div className="koma-frame journal-frame">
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
              title="关闭面板，后台继续记录"
              onClick={() => void desktopApi.closeMain()}
            >
              <X size={13} />
            </button>
          </div>
        </header>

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
            {readError && <div className="journal-load journal-load-warning" role="alert">本机记录未能刷新，正在显示上次读取的结果。{readError}</div>}
            <JournalView
              snapshot={snapshot}
              section={activeNav}
              selectedDate={selectedDate}
              onDate={handleSelectDate}
              onOpenMenu={() => setNavOpen((value) => !value)}
              navOpen={navOpen}
              onNavigate={handleSelectNav}
              onSavePrivacy={async (partial) => {
                const settings = await bridge.savePrivacySettings(partial);
                requestId.current++;
                setSnapshot((prev) => prev && { ...prev, settings });
              }}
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

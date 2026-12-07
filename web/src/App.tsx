import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react";
import {
  Copy,
  FileSpreadsheet,
  FileText,
  ListChecks,
  Minus,
  Pencil,
  Settings2,
  Square,
  Trash2,
  X,
} from "lucide-react";
import { bridge } from "./api/bridge";
import { desktopApi, isTauriRuntime, tauriListen } from "./api/tauri";
import type { AppSnapshot, PlanDto } from "./types/ledger";
import { fmtDuration } from "./v4/format";
import {
  ActionMenu,
  ConfirmDialog,
  PlanEditorDialog,
  type ActionMenuItem,
} from "./v4/KomaOverlays";
import { PrivacyView } from "./v4/PrivacyView";
import { isJournalSection, JournalView, type JournalSection } from "./journal/JournalView";
import { RulesView } from "./v4/RulesView";

type AppSection = JournalSection | "rules" | "privacy";

function getWindowKind(): "main" | "studio" {
  const params = new URLSearchParams(window.location.search);
  const w = params.get("window");
  if (w === "main") return "main";
  return "studio";
}

interface ToastState {
  message: string;
  undo: (() => void) | null;
}

interface MenuOverlayState {
  x: number;
  y: number;
  items: ActionMenuItem[];
}

interface ConfirmOverlayState {
  title: string;
  description: string;
  confirmLabel: string;
  onConfirm: () => void;
}

export function App() {
  const windowKind = getWindowKind();
  const [snapshot, setSnapshot] = useState<AppSnapshot | null>(null);
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const [activeNav, setActiveNav] = useState<AppSection>(() => {
    const view = new URLSearchParams(window.location.search).get("view");
    return view === "monitor" || view === "ledger" ? "monitor" : "devices";
  });
  const [navOpen, setNavOpen] = useState(false);
  const [isMaximized, setIsMaximized] = useState(false);
  const [toast, setToast] = useState<ToastState | null>(null);
  const [menuState, setMenuState] = useState<MenuOverlayState | null>(null);
  const [confirmState, setConfirmState] = useState<ConfirmOverlayState | null>(null);
  const [planEditorState, setPlanEditorState] = useState<{ open: boolean; plan: PlanDto | null }>({
    open: false,
    plan: null,
  });
  const toastTimerRef = useRef<number | null>(null);
  const selectedDateRef = useRef<string | null>(selectedDate);
  const mainRef = useRef<HTMLElement>(null);

  useEffect(() => {
    mainRef.current?.scrollTo(0, 0);
  }, [activeNav]);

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



  const showToast = useCallback((message: string, undo: (() => void) | null = null) => {
    setToast({ message, undo });
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, 5_500);
  }, []);

  const handleDeletePlan = useCallback(
    (planId: string, planName: string) => {
      void bridge.deletePlan(planId).then((nextSnap) => {
        setSnapshot(nextSnap);
        showToast(`已删除目标「${planName}」（已记录时长保留）`, null);
      });
    },
    [showToast]
  );

  const openPlanEditor = useCallback((plan: PlanDto | null) => {
    setNavOpen(false);
    setPlanEditorState({ open: true, plan });
  }, []);

  const handleSavePlan = useCallback(
    async (payload: {
      id?: string;
      name: string;
      description: string;
      keywords: string[];
      repos: string[];
      domains: string[];
      daily_target_ms?: number | null;
    }) => {
      const next = payload.id
        ? await bridge.updatePlan({
            id: payload.id,
            name: payload.name,
            description: payload.description,
            keywords: payload.keywords,
            repos: payload.repos,
            domains: payload.domains,
            daily_target_ms: payload.daily_target_ms ?? null,
          })
        : await bridge.addPlan({
            name: payload.name,
            description: payload.description,
            keywords: payload.keywords,
            repos: payload.repos,
            domains: payload.domains,
            daily_target_ms: payload.daily_target_ms ?? null,
          });
      setSnapshot(next);
      setPlanEditorState({ open: false, plan: null });
      showToast(payload.id ? `已更新目标「${payload.name}」` : `已新建目标「${payload.name}」`, null);
    },
    [showToast]
  );

  const handleExportLedger = useCallback(
    (format: "markdown" | "csv") => {
      const dateLabel = selectedDate ?? snapshot?.summary.date ?? "today";
      void bridge
        .exportDayLedger(selectedDate, format)
        .then((content) => {
          const ext = format === "markdown" ? "md" : "csv";
          const mime =
            format === "markdown" ? "text/markdown;charset=utf-8" : "text/csv;charset=utf-8";
          const blob = new Blob([content], { type: mime });
          const url = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = url;
          a.download = `koma-${dateLabel}.${ext}`;
          document.body.appendChild(a);
          a.click();
          a.remove();
          URL.revokeObjectURL(url);
          if (navigator.clipboard?.writeText) {
            void navigator.clipboard.writeText(content).catch(() => {});
          }
          showToast(
            format === "markdown"
              ? `已导出 ${dateLabel} Markdown 日报（同时复制到剪贴板）`
              : `已导出 ${dateLabel} CSV 明细`,
            null
          );
        })
        .catch(() => {
          showToast("导出失败，请稍后重试", null);
        });
    },
    [selectedDate, snapshot?.summary.date, showToast]
  );

  const openExportMenu = useCallback(
    (x: number, y: number) => {
      setMenuState({
        x,
        y,
        items: [
          { type: "label", text: "导出当日本地记录" },
          {
            type: "item",
            id: "export-md",
            label: "导出 Markdown 日报",
            icon: <FileText size={13.5} />,
            onSelect: () => handleExportLedger("markdown"),
          },
          {
            type: "item",
            id: "export-csv",
            label: "导出 CSV 明细",
            icon: <FileSpreadsheet size={13.5} />,
            onSelect: () => handleExportLedger("csv"),
          },
        ],
      });
    },
    [handleExportLedger]
  );

  const requestDeletePlan = useCallback(
    (plan: PlanDto) => {
      setConfirmState({
        title: `删除目标「${plan.name}」？`,
        description: `将删除该目标及其绑定的自动规则。已记录的 ${fmtDuration(plan.total_ms)} 时长会继续保留。`,
        confirmLabel: "删除目标",
        onConfirm: () => {
          setConfirmState(null);
          handleDeletePlan(plan.id, plan.name);
        },
      });
    },
    [handleDeletePlan]
  );

  const openPlanMenu = useCallback(
    (plan: PlanDto, x: number, y: number) => {
      setMenuState({
        x,
        y,
        items: [
          {
            type: "item",
            id: "edit-plan",
            label: "编辑目标与线索",
            icon: <Pencil size={13.5} />,
            onSelect: () => openPlanEditor(plan),
          },
          { type: "divider" },
          {
            type: "item",
            id: "delete-plan",
            label: "删除目标",
            icon: <Trash2 size={13.5} />,
            danger: true,
            onSelect: () => requestDeletePlan(plan),
          },
        ],
      });
    },
    [openPlanEditor, requestDeletePlan]
  );

  const isDarkroom = Boolean((snapshot?.widget.darkroom_remaining_ms ?? 0) > 0);
  const handleToggleDarkroom = useCallback(() => {
    const mins = isDarkroom ? 0 : 15;
    void bridge
      .setDarkroomTimer(mins)
      .then(() => bridge.getSnapshot(selectedDateRef.current).then(setSnapshot));
  }, [isDarkroom]);

  const handleSelectDate = useCallback((nextDate: string | null) => {
    setSelectedDate(nextDate);
  }, []);

  useEffect(() => {
    if (!snapshot) return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (menuState || confirmState || planEditorState.open) return;
      const ae = document.activeElement as HTMLElement | null;
      if (ae && ["INPUT", "TEXTAREA", "SELECT"].includes(ae.tagName)) return;

      if (e.key === "Escape" && navOpen) {
        setNavOpen(false);
        return;
      }

      if (e.key.toLowerCase() === "p" && !e.ctrlKey && !e.metaKey) {
        handleToggleDarkroom();
        return;
      }

      if ((e.key.toLowerCase() === "z" || (e.ctrlKey && e.key.toLowerCase() === "z")) && toast?.undo) {
        e.preventDefault();
        const fn = toast.undo;
        setToast(null);
        fn();
        return;
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    windowKind,
    snapshot,
    navOpen,
    toast,
    menuState,
    confirmState,
    planEditorState.open,
    handleToggleDarkroom,
  ]);

  if (!snapshot) {
    return (
      <div className="loading-shell">正在加载 Koma…</div>
    );
  }

  const handleSelectNav = (nextNav: AppSection) => {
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
              return <button type="button" key={id} aria-current={active ? "page" : undefined}
                className={active ? "journal-nav-current" : ""} onClick={() => handleSelectNav(id)}>
                <span>{label}</span>
              </button>;
            })}
          </nav>

          <div className="sidebar-spacer" />

          {isTauriRuntime() ? (
            <>
              <nav className="journal-nav journal-secondary" aria-label="管理">
                <button
                  type="button"
                  aria-current={activeNav === "rules" ? "page" : undefined}
                  className={activeNav === "rules" ? "journal-nav-current" : ""}
                  onClick={() => handleSelectNav("rules")}
                >
                  <ListChecks size={16} /><span>计划与规则</span>
                </button>

                <button
                  type="button"
                  aria-current={activeNav === "privacy" ? "page" : undefined}
                  className={activeNav === "privacy" ? "journal-nav-current" : ""}
                  onClick={() => handleSelectNav("privacy")}
                >
                  <Settings2 size={16} /><span>偏好设置</span>
                </button>
              </nav>

              <div className="sidebar-footer">
                <div className="footer-status">
                  <span className={`pulse-dot ${isDarkroom ? "paused" : ""}`} />
                  <span>{isDarkroom ? "仅计时" : "记录中"}</span>
                </div>
                <div className="footer-actions">
                  <button
                    type="button"
                    className={`mini-btn ${isDarkroom ? "paused" : ""}`}
                    aria-pressed={isDarkroom}
                    title={
                      isDarkroom
                        ? "恢复详细记录，重新采集窗口与标题 (P)"
                        : "切换为仅计时，不采集窗口与标题 (P)"
                    }
                    onClick={handleToggleDarkroom}
                  >
                    {isDarkroom ? "恢复详细记录" : "切换为仅计时"}
                  </button>
                </div>
              </div>
            </>
          ) : null}

          <div className="journal-colophon">
            <p>一天一天，<br />留下自己的生活。</p>
            <span>Asia / Shanghai</span>
          </div>
        </aside>

        <main ref={mainRef} className={`koma-main ${isJournalSection(activeNav) ? "journal-main" : ""}`}>
          <div className="canvas-inner">
            {isJournalSection(activeNav) ? (
              <JournalView
                snapshot={snapshot}
                section={activeNav}
                selectedDate={selectedDate}
                onDate={handleSelectDate}
                onOpenMenu={() => setNavOpen((value) => !value)}
                navOpen={navOpen}
                onNavigate={handleSelectNav}
                onSettings={() => handleSelectNav("privacy")}
              />
            ) : activeNav === "rules" ? (
              <RulesView
                snapshot={snapshot}
                onOpenNewPlan={() => openPlanEditor(null)}
                onOpenPlanMenu={openPlanMenu}
                onBlacklistRule={(featureKey) =>
                  void bridge.blacklistRuleCache(featureKey).then((next) => {
                    setSnapshot(next);
                    showToast(`已移除规则「${featureKey}」`, null);
                  })
                }
                onOpenMenu={() => setNavOpen((v) => !v)}
                navOpen={navOpen}
              />
            ) : (
              <PrivacyView
                snapshot={snapshot}
                onSavePrivacy={(partial) => bridge.savePrivacySettings(partial).then(setSnapshot)}
                onSaveApiKey={(kind, apiKey) =>
                  bridge.saveModelApiKey(kind, apiKey).then(setSnapshot)
                }
                onTriggerCloudSyncNow={() => bridge.triggerCloudSyncNow()}
                onOpenMenuAt={(x, y, items) => setMenuState({ x, y, items })}
                onRequestConfirm={setConfirmState}
                onOpenDataFolder={() => void bridge.openDataFolder()}
                onOpenExportMenu={openExportMenu}
                onPurgeHistoryDetailsNow={() =>
                  bridge.purgeHistoryDetailsNow().then(setSnapshot)
                }
                onToast={(msg, undo) => showToast(msg, undo ?? null)}
                onOpenMenu={() => setNavOpen((v) => !v)}
                navOpen={navOpen}
              />
            )}
          </div>
        </main>
      </div>

      <ActionMenu
        open={Boolean(menuState)}
        x={menuState?.x ?? 0}
        y={menuState?.y ?? 0}
        items={menuState?.items ?? []}
        onClose={() => setMenuState(null)}
      />

      <ConfirmDialog
        open={Boolean(confirmState)}
        title={confirmState?.title ?? ""}
        description={confirmState?.description ?? ""}
        confirmLabel={confirmState?.confirmLabel}
        onConfirm={() => confirmState?.onConfirm()}
        onCancel={() => setConfirmState(null)}
      />

      <PlanEditorDialog
        open={planEditorState.open}
        initialPlan={planEditorState.plan}
        onSave={handleSavePlan}
        onClose={() => setPlanEditorState({ open: false, plan: null })}
      />

      {toast ? (
        <div className="toast" role="status" aria-live="polite">
          <span>{toast.message}</span>
          {toast.undo ? (
            <button
              type="button"
              className="undo"
              onClick={() => {
                const fn = toast.undo;
                setToast(null);
                fn?.();
              }}
            >
              撤销
            </button>
          ) : null}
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

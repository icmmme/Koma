import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react";
import {
  Copy,
  FileSpreadsheet,
  FileText,
  Minus,
  MoreHorizontal,
  Pencil,
  Plus,
  Square,
  Trash2,
  X,
} from "lucide-react";
import { bridge } from "./api/bridge";
import { desktopApi, isTauriRuntime, tauriListen } from "./api/tauri";
import { DesktopWidgetWindow } from "./components/widgets/DesktopWidgetWindow";
import {
  loadSavedDockMode,
  saveDockMode,
  type DesktopDockMode,
} from "./components/widgets/types";
import { loadSavedTheme, saveTheme, type ThemeId } from "./themes/themes";
import type { AppSnapshot, BuiltBlockDto, PlanDto } from "./types/ledger";
import {
  blockPrimaryMeta,
  fmtClock,
  fmtDuration,
  formatCnDate,
  planColor,
  type LedgerNavId,
} from "./v4/format";
import {
  ActionMenu,
  ConfirmDialog,
  PlanEditorDialog,
  type ActionMenuItem,
} from "./v4/KomaOverlays";
import { PrivacyView } from "./v4/PrivacyView";
import { RulesView } from "./v4/RulesView";
import {
  blockMatchesNav,
  focusBlockTrigger,
  TodayLedgerView,
} from "./v4/TodayLedgerView";

function getWindowKind(): "widget" | "main" | "studio" {
  const params = new URLSearchParams(window.location.search);
  const w = params.get("window");
  if (w === "widget") return "widget";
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
  const [activeNav, setActiveNav] = useState<LedgerNavId>("all");
  const [viewMode, setViewMode] = useState<"list" | "timeline">("list");
  const [indexOpen, setIndexOpen] = useState(false);
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [navOpen, setNavOpen] = useState(false);
  const [theme, setTheme] = useState<ThemeId>(() => loadSavedTheme());
  const [dockMode, setDockMode] = useState<DesktopDockMode>(() => loadSavedDockMode());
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

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    saveTheme(theme);
  }, [theme]);

  useEffect(() => {
    if (windowKind === "widget") {
      document.documentElement.classList.add("dg-transparent-window");
      document.body.classList.add("dg-transparent-window");
    }
    return () => {
      document.documentElement.classList.remove("dg-transparent-window");
      document.body.classList.remove("dg-transparent-window");
    };
  }, [windowKind]);

  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === "dg_dock_mode") setDockMode(loadSavedDockMode());
      if (e.key === "dg_theme") setTheme(loadSavedTheme());
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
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

  const isTimelineVisible = activeNav === "all" && viewMode === "timeline";
  const isLedgerNav = activeNav !== "rules" && activeNav !== "privacy";

  const handleAssignBlock = useCallback(
    (blockKey: string, targetPlanId: string, label: string, restoreFocus = false) => {
      if (!snapshot) return;
      const item = snapshot.blocks.find((b) => b.block_key === blockKey);
      if (!item) return;
      const prevMeta = blockPrimaryMeta(item, snapshot.activities);
      if (!prevMeta.isEditable) return;
      if (prevMeta.catId === targetPlanId && prevMeta.status === "final") return;

      const savedNav = activeNav;
      const dateShort = formatCnDate(snapshot.summary.date).short;
      const startClock = fmtClock(item.start_utc_ms);
      const durText = fmtDuration(item.duration_ms);

      void bridge.submitCorrection(blockKey, targetPlanId).then((nextSnap) => {
        setSnapshot(nextSnap);
        showToast(`${dateShort} ${startClock} 的 ${durText} 已归入「${label}」（仅调整本段）`, () => {
          void bridge.submitCorrection(blockKey, prevMeta.catId).then((restored) => {
            setSnapshot(restored);
            if (savedNav !== "rules" && savedNav !== "privacy") {
              setActiveNav(savedNav);
            } else {
              setActiveNav("all");
            }
            setExpandedKey(blockKey);
            window.requestAnimationFrame(() => {
              focusBlockTrigger(blockKey, isTimelineVisible, isTimelineVisible);
            });
            showToast(`已恢复 ${dateShort} ${startClock}（${durText}）至「${prevMeta.catLabel}」`, null);
          });
        });

        if (activeNav === "unclassified") {
          const nextPending = nextSnap.blocks.find(
            (b) => !b.is_idle && blockPrimaryMeta(b, nextSnap.activities).status === "unidentified"
          );
          setExpandedKey(nextPending ? nextPending.block_key : null);
        }
        if (restoreFocus) {
          window.requestAnimationFrame(() => {
            focusBlockTrigger(blockKey, isTimelineVisible, isTimelineVisible);
          });
        }
      });
    },
    [snapshot, activeNav, isTimelineVisible, showToast]
  );

  const handleConfirmTentative = useCallback(
    (blockKey: string, planId: string, label: string) => {
      handleAssignBlock(blockKey, planId, label, true);
    },
    [handleAssignBlock]
  );

  const handleDeleteBlock = useCallback(
    (blockKey: string, startUtcMs: number, endUtcMs: number, durationMs: number) => {
      void bridge.deleteBlock(blockKey, startUtcMs, endUtcMs).then((nextSnap) => {
        setSnapshot(nextSnap);
        setExpandedKey((prev) => (prev === blockKey ? null : prev));
        showToast(
          `已删除 ${fmtClock(startUtcMs)} 的 ${fmtDuration(durationMs)} 记录`,
          null
        );
      });
    },
    [showToast]
  );

  const handleDeletePlan = useCallback(
    (planId: string, planName: string) => {
      void bridge.deletePlan(planId).then((nextSnap) => {
        setSnapshot(nextSnap);
        setActiveNav((prev) => (prev === planId ? "all" : prev));
        setExpandedKey(null);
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
          { type: "label", text: "导出当日账本" },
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

  const requestDeleteBlock = useCallback(
    (block: BuiltBlockDto) => {
      if (!snapshot) return;
      const meta = blockPrimaryMeta(block, snapshot.activities);
      setConfirmState({
        title: "删除这条活动记录？",
        description: `将彻底移除 ${fmtClock(block.start_utc_ms)}–${fmtClock(block.end_utc_ms)}「${meta.title}」（${fmtDuration(block.duration_ms)}），当日总时长同步扣减，此操作不可撤销。`,
        confirmLabel: "删除记录",
        onConfirm: () => {
          setConfirmState(null);
          handleDeleteBlock(
            block.block_key,
            block.start_utc_ms,
            block.end_utc_ms,
            block.duration_ms
          );
        },
      });
    },
    [snapshot, handleDeleteBlock]
  );

  const requestDeletePlan = useCallback(
    (plan: PlanDto) => {
      setConfirmState({
        title: `删除目标「${plan.name}」？`,
        description: `将删除该目标及其绑定的自动规则。已记录的 ${fmtDuration(plan.total_ms)} 时长仍会保留在账本中，不会被清零。`,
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

  const openBlockMenu = useCallback(
    (block: BuiltBlockDto, x: number, y: number) => {
      if (!snapshot) return;
      const meta = blockPrimaryMeta(block, snapshot.activities);
      const items: ActionMenuItem[] = [];
      if (meta.isEditable) {
        items.push({ type: "label", text: "归入目标" });
        snapshot.plans.forEach((plan, idx) => {
          const isCur = meta.catId === plan.id && meta.status === "final";
          items.push({
            type: "item",
            id: `assign-${plan.id}`,
            label: plan.name,
            icon: (
              <span
                className="g-dot"
                style={{ background: planColor(plan.id, snapshot.plans) }}
              />
            ),
            shortcut: idx < 9 ? String(idx + 1) : undefined,
            active: isCur,
            disabled: isCur,
            onSelect: () => handleAssignBlock(block.block_key, plan.id, plan.name, true),
          });
        });
        items.push({
          type: "item",
          id: "assign-routine",
          label: "日常其他",
          active: meta.catId === "category:日常其他" && meta.status === "final",
          disabled: meta.catId === "category:日常其他" && meta.status === "final",
          onSelect: () =>
            handleAssignBlock(block.block_key, "category:日常其他", "日常其他", true),
        });
        items.push({ type: "divider" });
      }
      items.push({
        type: "item",
        id: "delete-block",
        label: "删除这条记录",
        icon: <Trash2 size={13.5} />,
        shortcut: "Del",
        danger: true,
        onSelect: () => requestDeleteBlock(block),
      });
      setMenuState({ x, y, items });
    },
    [snapshot, handleAssignBlock, requestDeleteBlock]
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
    setExpandedKey(null);
  }, []);

  // Focus-scoped keyboard shortcuts (matching V4 spec strictly)
  useEffect(() => {
    if (windowKind === "widget" || !snapshot) return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (menuState || confirmState || planEditorState.open) return;
      const ae = document.activeElement as HTMLElement | null;
      if (ae && ["INPUT", "TEXTAREA", "SELECT"].includes(ae.tagName)) return;

      if (e.key === "Escape") {
        if (navOpen) {
          setNavOpen(false);
          return;
        }
        if (expandedKey) {
          const prev = expandedKey;
          setExpandedKey(null);
          window.requestAnimationFrame(() => focusBlockTrigger(prev, isTimelineVisible));
        }
        return;
      }

      if ((e.key === "Delete" || e.key === "Backspace") && isLedgerNav && expandedKey) {
        const visibleBlock = snapshot.blocks.find(
          (b) => b.block_key === expandedKey && blockMatchesNav(b, activeNav, snapshot)
        );
        if (visibleBlock) {
          e.preventDefault();
          requestDeleteBlock(visibleBlock);
          return;
        }
      }

      if (e.key.toLowerCase() === "p" && !e.ctrlKey && !e.metaKey) {
        handleToggleDarkroom();
        return;
      }

      if (e.key.toLowerCase() === "v" && activeNav === "all" && !e.ctrlKey && !e.metaKey) {
        setViewMode((prev) => (prev === "list" ? "timeline" : "list"));
        return;
      }

      if ((e.key.toLowerCase() === "z" || (e.ctrlKey && e.key.toLowerCase() === "z")) && toast?.undo) {
        e.preventDefault();
        const fn = toast.undo;
        setToast(null);
        fn();
        return;
      }

      if (/^[1-9]$/.test(e.key) && isLedgerNav && expandedKey && ae) {
        const idx = Number(e.key) - 1;
        const plan = snapshot.plans[idx];
        if (!plan) return;
        const insideSession = isTimelineVisible
          ? Boolean(ae.closest(`#tl-${CSS.escape(expandedKey)}`) || ae.closest("#tlInspector"))
          : Boolean(ae.closest(`#row-${CSS.escape(expandedKey)}`));
        if (!insideSession) return;
        const visibleBlock = snapshot.blocks.find(
          (b) => b.block_key === expandedKey && blockMatchesNav(b, activeNav, snapshot)
        );
        if (visibleBlock) {
          handleAssignBlock(visibleBlock.block_key, plan.id, plan.name, true);
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    windowKind,
    snapshot,
    activeNav,
    isLedgerNav,
    isTimelineVisible,
    expandedKey,
    navOpen,
    toast,
    menuState,
    confirmState,
    planEditorState.open,
    handleToggleDarkroom,
    handleAssignBlock,
    requestDeleteBlock,
  ]);

  if (!snapshot) {
    return windowKind === "widget" ? null : (
      <div className="loading-shell">正在加载 Koma 时间账本...</div>
    );
  }

  // Dedicated transparent floating widget window (?window=widget)
  if (windowKind === "widget") {
    return (
      <DesktopWidgetWindow
        dockMode={dockMode}
        summary={snapshot.summary}
        plans={snapshot.plans}
        todos={snapshot.todos}
        blocks={snapshot.blocks}
        widget={snapshot.widget}
        onCorrectBlock={(blockKey, planId) =>
          void bridge.submitCorrection(blockKey, planId).then(setSnapshot)
        }
        onAddTodo={(title, planId) => void bridge.addTodo(title, planId).then(setSnapshot)}
        onToggleTodo={(todoId) => void bridge.toggleTodo(todoId).then(setSnapshot)}
        onToggleDarkroom={handleToggleDarkroom}
        onOpenMainPanel={() => void desktopApi.openMainPanel()}
        onStartDragging={() => void desktopApi.startDragging()}
      />
    );
  }

  const activeBlocks = snapshot.blocks.filter((b) => !b.is_idle);
  const unCnt = activeBlocks.filter(
    (b) => blockPrimaryMeta(b, snapshot.activities).status === "unidentified"
  ).length;

  const handleSelectNav = (nextNav: LedgerNavId) => {
    setActiveNav(nextNav);
    setNavOpen(false);
    if (nextNav !== "rules" && nextNav !== "privacy") {
      const stillVisible = activeBlocks.some(
        (b) => b.block_key === expandedKey && blockMatchesNav(b, nextNav, snapshot)
      );
      if (!stillVisible) {
        if (nextNav === "unclassified") {
          const firstUn = activeBlocks.find(
            (b) => blockPrimaryMeta(b, snapshot.activities).status === "unidentified"
          );
          setExpandedKey(firstUn ? firstUn.block_key : null);
        } else {
          setExpandedKey(null);
        }
      }
    }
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

  const handleSelectDockMode = (mode: DesktopDockMode) => {
    setDockMode(mode);
    saveDockMode(mode);
    const [w, h] = mode === "free" ? [220, 124] : [360, 124];
    void desktopApi.setDockMode(mode, w, h);
  };

  return (
    <div className="koma-frame">
      {windowKind === "main" ? (
        <header
          className="koma-titlebar"
          onMouseDown={handleTitleMouseDown}
          onDoubleClick={handleTitleDoubleClick}
        >
          <span>Koma · 本地时间账本</span>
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
            <span className="brand-name">Koma</span>
            <span className="brand-tag">本地时间账本</span>
          </div>

          <div className="nav-group">
            <button
              type="button"
              className={`nav-btn ${activeNav === "all" ? "active" : ""}`}
              onClick={() => handleSelectNav("all")}
            >
              <span className="nav-left">
                <span className="nav-icon" style={{ color: "#F5B82E" }}>
                  ★
                </span>
                <span>今天</span>
              </span>
              <span className="nav-right">
                <span>{fmtDuration(snapshot.summary.total_ms)}</span>
              </span>
            </button>

            <button
              type="button"
              className={`nav-btn ${activeNav === "unclassified" ? "active" : ""}`}
              onClick={() => handleSelectNav("unclassified")}
            >
              <span className="nav-left">
                <span className="nav-icon" style={{ color: "var(--amber)" }}>
                  ◌
                </span>
                <span>待归类</span>
              </span>
              <span className="nav-right">
                {unCnt > 0 ? <span className="badge-amber">{unCnt}</span> : null}
                <span>{fmtDuration(snapshot.summary.unidentified_ms)}</span>
              </span>
            </button>

            <button
              type="button"
              className={`nav-btn ${activeNav === "accounted" ? "active" : ""}`}
              onClick={() => handleSelectNav("accounted")}
            >
              <span className="nav-left">
                <span className="nav-icon" style={{ color: "var(--sage)" }}>
                  ●
                </span>
                <span>已入账明细</span>
              </span>
              <span className="nav-right">{fmtDuration(snapshot.summary.identified_ms)}</span>
            </button>
          </div>

          <div className="sec-label-row">
            <span className="sec-label">目标账目</span>
            <button
              type="button"
              className="sec-add-btn"
              aria-label="新建目标"
              title="新建目标"
              onClick={() => openPlanEditor(null)}
            >
              <Plus size={13} />
            </button>
          </div>
          <div className="nav-group">
            {snapshot.plans.map((p) => {
              const pct =
                p.daily_target_ms && p.daily_target_ms > 0
                  ? Math.min(100, Math.round((p.today_ms / p.daily_target_ms) * 100))
                  : snapshot.summary.total_ms > 0
                    ? Math.round((p.today_ms / snapshot.summary.total_ms) * 100)
                    : 0;
              const color = planColor(p.id, snapshot.plans);
              return (
                <div
                  key={p.id}
                  className="nav-item-wrap"
                  onContextMenu={(e) => {
                    e.preventDefault();
                    openPlanMenu(p, e.clientX, e.clientY);
                  }}
                >
                  <button
                    type="button"
                    className={`nav-btn ${activeNav === p.id ? "active" : ""}`}
                    onClick={() => handleSelectNav(p.id)}
                  >
                    <span className="nav-left">
                      <span
                        className="ring-icon"
                        style={{ "--pct": `${pct}%`, "--ring-color": color } as React.CSSProperties}
                      />
                      <span>{p.name}</span>
                    </span>
                    <span className="nav-right nav-dur">{fmtDuration(p.today_ms)}</span>
                  </button>
                  <button
                    type="button"
                    className="nav-more-btn"
                    aria-label={`管理目标 ${p.name}`}
                    title="编辑或删除目标"
                    onClick={(e) => {
                      e.stopPropagation();
                      const rect = e.currentTarget.getBoundingClientRect();
                      openPlanMenu(p, rect.right, rect.bottom + 6);
                    }}
                  >
                    <MoreHorizontal size={14} />
                  </button>
                </div>
              );
            })}
            {snapshot.summary.blacklisted_ms > 0 ? (
              <button
                type="button"
                className={`nav-btn ${activeNav === "blacklisted" ? "active" : ""}`}
                onClick={() => handleSelectNav("blacklisted")}
              >
                <span className="nav-left">
                  <span
                    className="ring-icon"
                    style={
                      {
                        "--pct": "100%",
                        "--ring-color": "var(--slate)",
                      } as React.CSSProperties
                    }
                  />
                  <span>仅计时</span>
                </span>
                <span className="nav-right">{fmtDuration(snapshot.summary.blacklisted_ms)}</span>
              </button>
            ) : null}
          </div>

          <div className="sidebar-spacer" />

          <div className="secondary-nav">
            <button
              type="button"
              className={`nav-btn ${activeNav === "rules" ? "active" : ""}`}
              onClick={() => handleSelectNav("rules")}
            >
              <span className="nav-left">
                <span className="nav-icon">≡</span>
                <span>计划与规则</span>
              </span>
            </button>

            <button
              type="button"
              className={`nav-btn ${activeNav === "privacy" ? "active" : ""}`}
              onClick={() => handleSelectNav("privacy")}
            >
              <span className="nav-left">
                <span className="nav-icon">◎</span>
                <span>偏好设置</span>
              </span>
            </button>
          </div>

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
              <button
                type="button"
                className="theme-btn"
                aria-label="切换浅色或暗色外观"
                title="切换浅色 / 暗色外观"
                onClick={() => setTheme((prev) => (prev === "dark" ? "paper" : "dark"))}
              >
                ◐
              </button>
            </div>
          </div>
        </aside>

        <main className="koma-main">
          <div className="canvas-inner">
            {activeNav === "rules" ? (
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
            ) : activeNav === "privacy" ? (
              <PrivacyView
                snapshot={snapshot}
                dockMode={dockMode}
                onSelectDockMode={handleSelectDockMode}
                onSavePrivacy={(partial) => bridge.savePrivacySettings(partial).then(setSnapshot)}
                onSaveApiKey={(kind, apiKey) =>
                  bridge.saveModelApiKey(kind, apiKey).then(setSnapshot)
                }
                onRunAiClassifyNow={() =>
                  bridge.runAiClassifyNow(selectedDate).then(setSnapshot)
                }
                onToast={(msg, undo) => showToast(msg, undo ?? null)}
                onOpenMenu={() => setNavOpen((v) => !v)}
                navOpen={navOpen}
              />
            ) : (
              <TodayLedgerView
                snapshot={snapshot}
                activeNav={activeNav}
                selectedDate={selectedDate}
                onSelectDate={handleSelectDate}
                onOpenExportMenu={openExportMenu}
                viewMode={viewMode}
                onViewModeChange={setViewMode}
                indexOpen={indexOpen}
                onToggleIndex={() => setIndexOpen((v) => !v)}
                expandedKey={expandedKey}
                onExpandKey={setExpandedKey}
                onAssignBlock={(key, planId, label) => handleAssignBlock(key, planId, label, true)}
                onConfirmTentative={handleConfirmTentative}
                onRequestDeleteBlock={requestDeleteBlock}
                onOpenBlockMenu={openBlockMenu}
                onOpenPlanMenu={openPlanMenu}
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

import { useEffect, useState } from "react";
import { ChevronLeft, ChevronRight, MoreHorizontal, Sparkles, Trash2 } from "lucide-react";
import type { AppSnapshot, BuiltBlockDto, PlanDto } from "../types/ledger";
import {
  blockPrimaryMeta,
  computeDayWindow,
  fmtClock,
  fmtDuration,
  formatCnDate,
  minuteOfDay,
  planColor,
  planToneClass,
  recentDatesIso,
  shiftIsoDate,
  todayIsoDate,
  type LedgerNavId,
} from "./format";

interface TodayLedgerViewProps {
  snapshot: AppSnapshot;
  activeNav: LedgerNavId;
  selectedDate: string | null;
  onSelectDate: (date: string | null) => void;
  viewMode: "list" | "timeline";
  onViewModeChange: (mode: "list" | "timeline") => void;
  indexOpen: boolean;
  onToggleIndex: () => void;
  expandedKey: string | null;
  onExpandKey: (key: string | null) => void;
  onAssignBlock: (blockKey: string, targetPlanId: string, label: string) => void;
  onConfirmTentative: (blockKey: string, planId: string, label: string) => void;
  onRequestDeleteBlock: (block: BuiltBlockDto) => void;
  onOpenBlockMenu: (block: BuiltBlockDto, x: number, y: number) => void;
  onOpenPlanMenu: (plan: PlanDto, x: number, y: number) => void;
  onRunAiClassifyNow?: () => Promise<void>;
  onOpenMenu: () => void;
  navOpen: boolean;
}

export function focusBlockTrigger(
  blockKey: string | null,
  isTimeline: boolean,
  preventScroll = false
): void {
  if (!blockKey) return;
  const el = isTimeline
    ? document.getElementById(`tl-${blockKey}`)
    : document.querySelector<HTMLElement>(`#row-${CSS.escape(blockKey)} .entry-top`);
  el?.focus(preventScroll ? { preventScroll: true } : undefined);
}

export function blockMatchesNav(
  block: BuiltBlockDto,
  nav: LedgerNavId,
  snapshot: AppSnapshot
): boolean {
  if (block.is_idle) return false;
  const meta = blockPrimaryMeta(block, snapshot.activities);
  if (nav === "all") return true;
  if (nav === "unclassified") return meta.status === "unidentified";
  if (nav === "blacklisted") return meta.status === "blacklisted";
  if (nav === "accounted") {
    return meta.status !== "unidentified" && meta.status !== "blacklisted";
  }
  if (nav === "routine") {
    return (
      meta.status !== "unidentified" &&
      meta.status !== "blacklisted" &&
      !snapshot.plans.some((p) => p.id === meta.catId)
    );
  }
  return meta.catId === nav;
}

export function TodayLedgerView({
  snapshot,
  activeNav,
  selectedDate,
  onSelectDate,
  viewMode,
  onViewModeChange,
  indexOpen,
  onToggleIndex,
  expandedKey,
  onExpandKey,
  onAssignBlock,
  onConfirmTentative,
  onRequestDeleteBlock,
  onOpenBlockMenu,
  onOpenPlanMenu,
  onRunAiClassifyNow,
  onOpenMenu,
  navOpen,
}: TodayLedgerViewProps) {
  const [flashKey, setFlashKey] = useState<string | null>(null);
  const [runningAi, setRunningAi] = useState(false);

  useEffect(() => {
    if (!flashKey) return;
    const t = window.setTimeout(() => setFlashKey(null), 900);
    return () => window.clearTimeout(t);
  }, [flashKey]);

  const activeBlocks = snapshot.blocks
    .filter((b) => !b.is_idle)
    .slice()
    .sort((a, b) => a.start_utc_ms - b.start_utc_ms);

  const todayIso = todayIsoDate();
  const currentIso = selectedDate ?? snapshot.summary.date ?? todayIso;
  const isToday = selectedDate === null || currentIso === todayIso;
  const yesterdayIso = shiftIsoDate(todayIso, -1);
  const dateInfo = formatCnDate(currentIso);
  const showToggle = activeNav === "all";
  const isTimeline = showToggle && viewMode === "timeline";
  const showIndex = showToggle && viewMode === "list";

  const scopedBlocks = activeBlocks.filter((b) => blockMatchesNav(b, activeNav, snapshot));

  // Header metadata derived from Rust summary DTOs
  let heading = isToday ? `今天 · ${dateInfo.short}` : `${dateInfo.short} · ${dateInfo.weekday}`;
  let iconNode: React.ReactNode = <span className="star-mark">★</span>;
  let mainDurationMs = snapshot.summary.total_ms;
  let subText = "";

  const unCnt = activeBlocks.filter(
    (b) => blockPrimaryMeta(b, snapshot.activities).status === "unidentified"
  ).length;
  const tentCnt = activeBlocks.filter(
    (b) => blockPrimaryMeta(b, snapshot.activities).status === "tentative"
  ).length;

  if (activeNav === "all") {
    if (activeBlocks.length === 0) subText = `${dateInfo.weekday} · 暂无记录`;
    else if (unCnt > 0) subText = `${dateInfo.weekday} · ${unCnt} 笔待归类`;
    else if (tentCnt > 0) subText = `${dateInfo.weekday} · ${tentCnt} 笔暂定待核对`;
    else subText = `${dateInfo.weekday} · 已全部入账`;
  } else if (activeNav === "unclassified") {
    iconNode = <span style={{ color: "var(--amber)", fontSize: 18, lineHeight: 1 }}>◌</span>;
    heading = `待归类 · ${dateInfo.short}`;
    mainDurationMs = snapshot.summary.unidentified_ms;
    subText = scopedBlocks.length
      ? `${scopedBlocks.length} 笔待确认 · 全天 ${fmtDuration(snapshot.summary.total_ms)}`
      : "当天的待归类片段已处理完";
  } else if (activeNav === "accounted") {
    iconNode = <span style={{ color: "var(--sage)", fontSize: 16, lineHeight: 1 }}>●</span>;
    heading = `已入账明细 · ${dateInfo.short}`;
    mainDurationMs = snapshot.summary.identified_ms;
    subText = `${scopedBlocks.length} 笔已入账 · 全天 ${fmtDuration(snapshot.summary.total_ms)}`;
  } else {
    const plan = snapshot.plans.find((p) => p.id === activeNav);
    const color = plan ? planColor(plan.id, snapshot.plans) : "var(--slate)";
    iconNode = <span className="g-dot" style={{ width: 10, height: 10, background: color }} />;
    heading = `${plan ? plan.name : activeNav === "blacklisted" ? "仅计时" : "日常活动"} · ${dateInfo.short}`;
    mainDurationMs = plan
      ? plan.today_ms
      : activeNav === "blacklisted"
        ? snapshot.summary.blacklisted_ms
        : scopedBlocks.reduce((acc, b) => acc + b.duration_ms, 0);
    if (plan?.daily_target_ms && plan.daily_target_ms > 0) {
      subText = `${scopedBlocks.length} 笔记录 · ${isToday ? "今日目标" : "当日目标"} ${fmtDuration(plan.daily_target_ms)}`;
    } else {
      subText = `${scopedBlocks.length} 笔记录 · 全天 ${fmtDuration(snapshot.summary.total_ms)}`;
    }
  }

  const jumpToBlock = (blockKey: string) => {
    onExpandKey(blockKey);
    setFlashKey(blockKey);
    window.requestAnimationFrame(() => {
      if (isTimeline) {
        document
          .querySelector("#tlInspector .drawer-actions")
          ?.scrollIntoView({ behavior: "smooth", block: "nearest" });
        focusBlockTrigger(blockKey, true, true);
      } else {
        document
          .getElementById(`row-${blockKey}`)
          ?.scrollIntoView({ behavior: "smooth", block: "center" });
        focusBlockTrigger(blockKey, false);
      }
    });
  };

  const renderDrawer = (block: BuiltBlockDto) => {
    const meta = blockPrimaryMeta(block, snapshot.activities);
    const frags = block.interleave_summary ?? [];
    const fragMins = frags.reduce((a, b) => a + Math.round(b.duration_ms / 60_000), 0);

    const statusLine = !meta.isEditable
      ? null
      : meta.isUserCorrected
        ? `已由你调整为 · ${meta.catLabel}`
        : meta.status === "final"
          ? `已自动归入 · ${meta.catLabel}`
          : meta.status === "tentative"
            ? `系统暂定归入 · ${meta.catLabel}`
            : null;

    const orderedPlans = snapshot.plans.slice();
    if (meta.status === "tentative") {
      orderedPlans.sort((a, b) =>
        a.id === meta.catId ? -1 : b.id === meta.catId ? 1 : 0
      );
    }

    return (
      <div className="drawer">
        <div className="drawer-actions">
          {meta.isEditable &&
            orderedPlans.map((plan, idx) => {
              const isCur = meta.catId === plan.id;
              const hint = idx < 9 ? String(idx + 1) : undefined;
              if (isCur && meta.status === "tentative") {
                return (
                  <button
                    key={plan.id}
                    type="button"
                    className="act-btn primary"
                    onClick={(e) => {
                      e.stopPropagation();
                      onConfirmTentative(block.block_key, plan.id, plan.name);
                    }}
                  >
                    <span>确认归入{plan.name}</span>
                    {hint ? <span className="kbd-hint">{hint}</span> : null}
                  </button>
                );
              }
              return (
                <button
                  key={plan.id}
                  type="button"
                  className="act-btn"
                  disabled={isCur}
                  onClick={(e) => {
                    e.stopPropagation();
                    onAssignBlock(block.block_key, plan.id, plan.name);
                  }}
                >
                  <span>{isCur ? `已归入${plan.name}` : `归入${plan.name}`}</span>
                  {!isCur && hint ? <span className="kbd-hint">{hint}</span> : null}
                </button>
              );
            })}

          {meta.isEditable && (
            <button
              type="button"
              className="act-btn"
              disabled={meta.catId === "category:日常其他"}
              onClick={(e) => {
                e.stopPropagation();
                onAssignBlock(block.block_key, "category:日常其他", "日常其他");
              }}
            >
              <span>
                {meta.catId === "category:日常其他" ? "已归入日常" : "归入日常"}
              </span>
            </button>
          )}

          <div className="drawer-actions-right">
            <button
              type="button"
              className="act-btn danger-quiet"
              onClick={(e) => {
                e.stopPropagation();
                onRequestDeleteBlock(block);
              }}
            >
              <Trash2 size={13} />
              <span>删除</span>
              <span className="kbd-hint">Del</span>
            </button>

            <button
              type="button"
              className="act-btn quiet"
              onClick={(e) => {
                e.stopPropagation();
                const prev = expandedKey;
                onExpandKey(null);
                window.requestAnimationFrame(() => focusBlockTrigger(prev, isTimeline));
              }}
            >
              <span>收起</span>
              <span className="kbd-hint">Esc</span>
            </button>
          </div>
        </div>

        <div className="drawer-meta-line">
          {statusLine ? <div className="drawer-status">{statusLine}</div> : null}
          {meta.summary ? <div className="drawer-summary">{meta.summary}</div> : null}
          <div className="drawer-evidence">{meta.evidence}</div>
        </div>

        {frags.length > 0 ? (
          <details className="frag-details">
            <summary>
              <span>
                查看已计入的 {frags.length} 段短活动（共 {fragMins}m，无需重复累加）
              </span>
            </summary>
            <div className="frag-items">
              {frags.map((f, i) => (
                <div className="frag-item" key={`${f.label}-${i}`}>
                  <span>
                    {f.label} · {f.switch_count} 次切换
                  </span>
                  <span className="muted">{fmtDuration(f.duration_ms)}</span>
                </div>
              ))}
            </div>
          </details>
        ) : null}
      </div>
    );
  };

  // Dynamic true-clock bounds
  const dayWin = computeDayWindow(activeBlocks);
  const spanMin = Math.max(60, dayWin.endMin - dayWin.startMin);

  const renderIndexBox = () => {
    const am = activeBlocks.filter((b) => minuteOfDay(b.start_utc_ms) < 12 * 60 + 30);
    const pm = activeBlocks.filter((b) => minuteOfDay(b.start_utc_ms) >= 12 * 60 + 30);

    const tickHours = [dayWin.startHour, 12, 15, dayWin.endHour].filter(
      (h, i, arr) => h >= dayWin.startHour && h <= dayWin.endHour && arr.indexOf(h) === i
    );

    const renderIdxCol = (list: BuiltBlockDto[]) =>
      list.map((b) => {
        const meta = blockPrimaryMeta(b, snapshot.activities);
        const color = planColor(meta.catId, snapshot.plans);
        return (
          <button
            key={b.block_key}
            type="button"
            className="idx-row"
            onClick={() => jumpToBlock(b.block_key)}
          >
            <span className="idx-left">
              <span className="idx-time">{fmtClock(b.start_utc_ms)}</span>
              <span className="idx-dot" style={{ background: color }} />
              <span className="idx-app">{meta.app}</span>
            </span>
            <span className="idx-dur">{fmtDuration(b.duration_ms)}</span>
          </button>
        );
      });

    return (
      <div className="index-box">
        <button
          type="button"
          className="index-head"
          aria-expanded={indexOpen}
          onClick={onToggleIndex}
        >
          <span className="index-title">
            <span>{indexOpen ? "⌄" : "›"}</span>
            <span>当日索引</span>
          </span>
          <span className="index-meta">{activeBlocks.length} 段 · 空白处无记录</span>
        </button>

        <div className="ribbon-wrap">
          <div className="ribbon-track">
            {activeBlocks.map((b) => {
              const meta = blockPrimaryMeta(b, snapshot.activities);
              const startM = minuteOfDay(b.start_utc_ms);
              const durM = Math.max(1, b.duration_ms / 60_000);
              const left = Math.max(0, ((startM - dayWin.startMin) / spanMin) * 100);
              const width = Math.min(100 - left, Math.max(1.2, (durM / spanMin) * 100));
              return (
                <button
                  key={b.block_key}
                  type="button"
                  className="ribbon-seg"
                  aria-label={`${fmtClock(b.start_utc_ms)}–${fmtClock(b.end_utc_ms)} ${meta.app} ${fmtDuration(b.duration_ms)}`}
                  title={`${fmtClock(b.start_utc_ms)}–${fmtClock(b.end_utc_ms)} · ${meta.app} · ${fmtDuration(b.duration_ms)}`}
                  style={{
                    left: `${left.toFixed(2)}%`,
                    width: `${width.toFixed(2)}%`,
                    background: planColor(meta.catId, snapshot.plans),
                  }}
                  onClick={() => jumpToBlock(b.block_key)}
                />
              );
            })}
          </div>
          <div className="ribbon-ticks">
            {tickHours.map((h, idx) => {
              const min = h * 60;
              const pct = Math.min(100, Math.max(0, ((min - dayWin.startMin) / spanMin) * 100));
              const align = idx === 0 ? "0%" : idx === tickHours.length - 1 ? "-100%" : "-50%";
              return (
                <span
                  key={h}
                  style={{ left: `${pct.toFixed(2)}%`, transform: `translateX(${align})` }}
                >
                  {String(h).padStart(2, "0")}:00
                </span>
              );
            })}
          </div>
        </div>

        {indexOpen ? (
          <div className="index-cols">
            <div>
              <div className="col-cap">上午</div>
              {am.length ? renderIdxCol(am) : <div className="idx-dur">无记录</div>}
            </div>
            <div>
              <div className="col-cap">下午</div>
              {pm.length ? renderIdxCol(pm) : <div className="idx-dur">无记录</div>}
            </div>
          </div>
        ) : null}
      </div>
    );
  };

  const renderList = () => {
    if (scopedBlocks.length === 0) {
      return (
        <div className="empty-state">
          {activeNav === "unclassified" ? "当天的待归类片段已处理完" : "当前分类下暂无记录"}
        </div>
      );
    }

    // Group in canonical ledger order: unidentified -> plans -> other categories -> blacklisted
    const groups = new Map<string, { label: string; isUnid: boolean; items: BuiltBlockDto[] }>();
    const ensureGroup = (id: string, label: string, isUnid = false) => {
      if (!groups.has(id)) groups.set(id, { label, isUnid, items: [] });
      return groups.get(id)!;
    };

    if (activeNav === "all" || activeNav === "unclassified") {
      scopedBlocks
        .filter((b) => blockPrimaryMeta(b, snapshot.activities).status === "unidentified")
        .forEach((b) => ensureGroup("unidentified", "待归类", true).items.push(b));
    }

    snapshot.plans.forEach((p) => {
      const matched = scopedBlocks.filter(
        (b) => blockPrimaryMeta(b, snapshot.activities).catId === p.id
      );
      if (matched.length) ensureGroup(p.id, p.name).items.push(...matched);
    });

    scopedBlocks.forEach((b) => {
      const meta = blockPrimaryMeta(b, snapshot.activities);
      if (meta.status === "unidentified") return;
      if (snapshot.plans.some((p) => p.id === meta.catId)) return;
      ensureGroup(meta.catId, meta.catLabel).items.push(b);
    });

    return [...groups.entries()].map(([gId, group]) => {
      const groupMs = group.items.reduce((acc, b) => acc + b.duration_ms, 0);
      return (
        <div key={gId}>
          <div className={`group-head ${group.isUnid ? "unclassified" : ""}`}>
            <span>{group.label}</span>
            <span className="sum">{fmtDuration(groupMs)}</span>
          </div>
          {group.items.map((b) => {
            const meta = blockPrimaryMeta(b, snapshot.activities);
            const isExp = expandedKey === b.block_key;
            const isPend = meta.status === "unidentified";
            const color = planColor(meta.catId, snapshot.plans);
            const frags = b.interleave_summary ?? [];
            const fragMins = frags.reduce((a, f) => a + Math.round(f.duration_ms / 60_000), 0);
            const interleaveNote = frags.length
              ? ` · 含 ${frags.length} 段短活动，共 ${fragMins}m（已计入）`
              : "";

            return (
              <div
                key={b.block_key}
                id={`row-${b.block_key}`}
                className={`entry-row ${isExp ? "expanded" : ""} ${
                  flashKey === b.block_key ? "flash" : ""
                }`}
                onContextMenu={(e) => {
                  e.preventDefault();
                  onOpenBlockMenu(b, e.clientX, e.clientY);
                }}
              >
                <div className="entry-head">
                  <button
                    type="button"
                    className="entry-top"
                    aria-expanded={isExp}
                    onClick={() => {
                      onExpandKey(isExp ? null : b.block_key);
                      window.requestAnimationFrame(() => focusBlockTrigger(b.block_key, false));
                    }}
                  >
                    <span className="ledger-glyph">
                      {isPend ? (
                        <span className="g-ring" />
                      ) : (
                        <span className="g-dot" style={{ background: color }} />
                      )}
                    </span>
                    <span className="entry-main">
                      <div className="entry-title">{meta.title}</div>
                      <div className="entry-sub">
                        {meta.app} · {fmtClock(b.start_utc_ms)}–{fmtClock(b.end_utc_ms)}
                        {interleaveNote}
                      </div>
                    </span>
                    <span className="entry-right">
                      {isPend ? <span className="tag-pend">待确认</span> : null}
                      {meta.status === "tentative" ? <span className="tag-tent">暂定</span> : null}
                      <span>{fmtDuration(b.duration_ms)}</span>
                    </span>
                  </button>
                  <div className="row-hover-actions">
                    <button
                      type="button"
                      className="icon-act-btn"
                      aria-label="更多操作"
                      title="归类或管理记录（右键）"
                      onClick={(e) => {
                        e.stopPropagation();
                        const rect = e.currentTarget.getBoundingClientRect();
                        onOpenBlockMenu(b, rect.right, rect.bottom + 6);
                      }}
                    >
                      <MoreHorizontal size={14} />
                    </button>
                    <button
                      type="button"
                      className="icon-act-btn danger"
                      aria-label="删除记录"
                      title="删除这条记录"
                      onClick={(e) => {
                        e.stopPropagation();
                        onRequestDeleteBlock(b);
                      }}
                    >
                      <Trash2 size={13.5} />
                    </button>
                  </div>
                </div>
                {isExp ? renderDrawer(b) : null}
              </div>
            );
          })}
        </div>
      );
    });
  };

  const renderTimeline = () => {
    const spanHours = Math.max(4, dayWin.endHour - dayWin.startHour);
    const pxPerHour = Math.max(45, Math.min(114, Math.round(440 / spanHours)));
    const pxPerMin = pxPerHour / 60;
    const totalHeight = Math.max(360, spanHours * pxPerHour + 20);
    const hours: number[] = [];
    for (let h = dayWin.startHour; h <= dayWin.endHour; h += 1) hours.push(h);

    const gaps: Array<{ top: number; height: number; ms: number }> = [];
    for (let i = 0; i < activeBlocks.length - 1; i += 1) {
      const endA = minuteOfDay(activeBlocks[i].end_utc_ms);
      const startB = minuteOfDay(activeBlocks[i + 1].start_utc_ms);
      const gapMin = startB - endA;
      if (gapMin >= 35) {
        gaps.push({
          top: (endA - dayWin.startMin) * pxPerMin,
          height: gapMin * pxPerMin,
          ms: activeBlocks[i + 1].start_utc_ms - activeBlocks[i].end_utc_ms,
        });
      }
    }

    const selItem = activeBlocks.find((b) => b.block_key === expandedKey) ?? null;
    const selMeta = selItem ? blockPrimaryMeta(selItem, snapshot.activities) : null;

    return (
      <div className="timeline-wrap">
        <div className="tl-grid" style={{ height: `${totalHeight}px` }}>
          <div className="tl-hours">
            {hours.map((h) => (
              <div
                key={h}
                className="tl-hr"
                style={{ top: `${(h - dayWin.startHour) * pxPerHour}px` }}
              >
                {String(h).padStart(2, "0")}:00
              </div>
            ))}
          </div>
          <div className="tl-col">
            {hours.map((h) => (
              <div
                key={`line-${h}`}
                className="tl-line"
                style={{ top: `${(h - dayWin.startHour) * pxPerHour}px` }}
              />
            ))}
            {gaps.map((g, i) => (
              <div
                key={`gap-${i}`}
                className="tl-gap-note"
                style={{ top: `${g.top.toFixed(1)}px`, height: `${g.height.toFixed(1)}px` }}
              >
                无记录 · {fmtDuration(g.ms)}
              </div>
            ))}
            {activeBlocks.map((b, idx) => {
              const meta = blockPrimaryMeta(b, snapshot.activities);
              const startM = minuteOfDay(b.start_utc_ms);
              const durM = b.duration_ms / 60_000;
              const top = (startM - dayWin.startMin) * pxPerMin;
              const nextStartTop =
                idx < activeBlocks.length - 1
                  ? (minuteOfDay(activeBlocks[idx + 1].start_utc_ms) - dayWin.startMin) * pxPerMin - 1
                  : Number.POSITIVE_INFINITY;
              const height = Math.max(
                12,
                Math.min(nextStartTop - top, Math.max(22, durM * pxPerMin - 1))
              );
              const isCompact = height < 22;
              const toneCls = planToneClass(meta.catId, snapshot.plans);
              const isSel = expandedKey === b.block_key;
              return (
                <button
                  key={b.block_key}
                  id={`tl-${b.block_key}`}
                  type="button"
                  aria-pressed={isSel}
                  className={`tl-block ${toneCls} ${isCompact ? "is-compact" : ""} ${isSel ? "selected" : ""}`}
                  style={{ top: `${top.toFixed(1)}px`, height: `${height.toFixed(1)}px` }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    onOpenBlockMenu(b, e.clientX, e.clientY);
                  }}
                  onClick={() => {
                    onExpandKey(b.block_key);
                    window.requestAnimationFrame(() => {
                      document
                        .querySelector("#tlInspector .drawer-actions")
                        ?.scrollIntoView({ behavior: "smooth", block: "nearest" });
                      focusBlockTrigger(b.block_key, true, true);
                    });
                  }}
                >
                  <div className="tl-b-top">
                    <span className="tl-b-title">
                      {meta.app} · {meta.title}
                    </span>
                    <span className="tl-b-dur">{fmtDuration(b.duration_ms)}</span>
                  </div>
                  {height >= 38 ? (
                    <div className="tl-b-sub">
                      {fmtClock(b.start_utc_ms)}–{fmtClock(b.end_utc_ms)} · {meta.catLabel}
                      {meta.status === "tentative" ? "（暂定）" : ""}
                    </div>
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>

        {selItem && selMeta ? (
          <div className="tl-inspector" id="tlInspector">
            <div className="tl-inspector-head">
              <strong>{selMeta.title}</strong>
              <span className="index-meta">
                {fmtClock(selItem.start_utc_ms)}–{fmtClock(selItem.end_utc_ms)} ·{" "}
                {fmtDuration(selItem.duration_ms)}
              </span>
            </div>
            {renderDrawer(selItem)}
          </div>
        ) : (
          <div className="tl-inspector" style={{ color: "var(--muted)", fontSize: "12.5px" }}>
            点击上方任意时段色块，即可查看判断依据并确认或调整归属。
          </div>
        )}
      </div>
    );
  };

  const activePlan = snapshot.plans.find((p) => p.id === activeNav) ?? null;
  const recent7 = recentDatesIso(todayIso, 7);
  const heatmapByDate = new Map(snapshot.heatmap.map((d) => [d.date, d.total_ms]));

  const handleStepDate = (delta: number) => {
    const nextIso = shiftIsoDate(currentIso, delta);
    if (nextIso >= todayIso) {
      onSelectDate(null);
    } else {
      onSelectDate(nextIso);
    }
  };

  const dateChipLabel = isToday
    ? `今天 / ${dateInfo.short}`
    : currentIso === yesterdayIso
      ? `昨天 / ${dateInfo.short}`
      : `${dateInfo.short} ${dateInfo.weekday}`;

  return (
    <>
      <div className="head-row">
        <div className="head-left">
          <button
            type="button"
            className="menu-btn"
            aria-label="打开导航"
            aria-expanded={navOpen}
            onClick={onOpenMenu}
          >
            ☰
          </button>
          <h1 className="page-title">
            {iconNode}
            <span>{heading}</span>
          </h1>
        </div>
        <div className="head-right">
          {showToggle ? (
            <div className="view-seg" role="group" aria-label="视图切换">
              <button
                type="button"
                className={`seg-btn ${viewMode === "list" ? "active" : ""}`}
                onClick={() => onViewModeChange("list")}
              >
                清单
              </button>
              <button
                type="button"
                className={`seg-btn ${viewMode === "timeline" ? "active" : ""}`}
                onClick={() => onViewModeChange("timeline")}
              >
                时间轴
              </button>
            </div>
          ) : null}
          {activeNav === "unclassified" &&
          snapshot.settings.outbound_level !== "local_only" &&
          scopedBlocks.length > 0 &&
          onRunAiClassifyNow ? (
            <button
              type="button"
              className="act-btn"
              disabled={runningAi}
              onClick={() => {
                setRunningAi(true);
                void onRunAiClassifyNow().finally(() => setRunningAi(false));
              }}
            >
              <Sparkles size={13} />
              <span>{runningAi ? "整理中..." : "立即整理"}</span>
            </button>
          ) : null}
          {activePlan ? (
            <button
              type="button"
              className="icon-act-btn head-more-btn"
              aria-label={`管理目标 ${activePlan.name}`}
              title="编辑或删除目标"
              onClick={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                onOpenPlanMenu(activePlan, rect.right, rect.bottom + 6);
              }}
            >
              <MoreHorizontal size={15} />
            </button>
          ) : null}
          <div className="total-block">
            <div className="total-val">{fmtDuration(mainDurationMs)}</div>
            <div className="total-sub">{subText}</div>
          </div>
        </div>
      </div>

      <div className="date-bar" aria-label="日期切换">
        <div className="date-stepper">
          <button
            type="button"
            className="date-nav-btn"
            aria-label="前一天"
            title="查看前一天"
            onClick={() => handleStepDate(-1)}
          >
            <ChevronLeft size={14} />
          </button>
          <span className="date-current">{dateChipLabel}</span>
          <button
            type="button"
            className="date-nav-btn"
            aria-label="后一天"
            title="查看后一天"
            disabled={isToday}
            onClick={() => handleStepDate(1)}
          >
            <ChevronRight size={14} />
          </button>
          {!isToday ? (
            <button
              type="button"
              className="date-today-btn"
              onClick={() => onSelectDate(null)}
            >
              回到今天
            </button>
          ) : null}
        </div>

        <div className="date-pills" role="group" aria-label="最近 7 天">
          {recent7.map((iso) => {
            const isSel = iso === currentIso;
            const isPillToday = iso === todayIso;
            const dayNum = Number(iso.split("-")[2]);
            const hasData = (heatmapByDate.get(iso) ?? 0) > 0;
            const pillDate = formatCnDate(iso);
            return (
              <button
                key={iso}
                type="button"
                className={`date-pill ${isSel ? "active" : ""}`}
                title={`${pillDate.short} ${pillDate.weekday}`}
                aria-pressed={isSel}
                onClick={() => onSelectDate(isPillToday ? null : iso)}
              >
                <span>{isPillToday ? "今" : dayNum}</span>
                {hasData ? <span className="date-pill-dot" /> : null}
              </button>
            );
          })}
        </div>
      </div>

      {showIndex ? renderIndexBox() : null}
      {isTimeline ? renderTimeline() : renderList()}
    </>
  );
}

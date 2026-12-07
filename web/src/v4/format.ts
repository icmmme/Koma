import type {
  ActivityBreakdownItemDto,
  BuiltBlockDto,
  PlanDto,
} from "../types/ledger";

export type LedgerNavId =
  | "all"
  | "monitor"
  | "unclassified"
  | "accounted"
  | "routine"
  | "blacklisted"
  | "rules"
  | "privacy"
  | string;

export interface BlockMeta {
  catId: string;
  catLabel: string;
  app: string;
  title: string;
  summary: string | null;
  evidence: string;
  status: "unidentified" | "blacklisted" | "tentative" | "final";
  isUserCorrected: boolean;
  isEditable: boolean;
}

const PLAN_TONE_CLASSES = ["tone-blue", "tone-sage", "tone-violet", "tone-teal"] as const;
const PLAN_COLORS = ["var(--blue)", "var(--sage)", "var(--violet)", "var(--teal)"] as const;

export function fmtDuration(ms: number): string {
  const totalMins = Math.max(0, Math.round(ms / 60_000));
  const h = Math.floor(totalMins / 60);
  const m = totalMins % 60;
  if (h === 0) return `${m}m`;
  if (m === 0) return `${h}h`;
  return `${h}h ${m}m`;
}

export function fmtClock(utcMs: number): string {
  const d = new Date(utcMs);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function minuteOfDay(utcMs: number): number {
  const d = new Date(utcMs);
  return d.getHours() * 60 + d.getMinutes();
}

export function formatCnDate(isoDate: string): { short: string; weekday: string; title: string } {
  const [y, m, d] = isoDate.split("-").map(Number);
  if (!y || !m || !d) {
    return { short: isoDate, weekday: "", title: isoDate };
  }
  const dt = new Date(y, m - 1, d);
  const weekdays = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
  const short = `${m}月${d}日`;
  const weekday = weekdays[dt.getDay()] ?? "";
  return { short, weekday, title: `${short}` };
}

export function todayIsoDate(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function shiftIsoDate(isoDate: string, deltaDays: number): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  const dt = new Date(y || 2026, (m || 1) - 1, (d || 1) + deltaDays);
  const ny = dt.getFullYear();
  const nm = String(dt.getMonth() + 1).padStart(2, "0");
  const nd = String(dt.getDate()).padStart(2, "0");
  return `${ny}-${nm}-${nd}`;
}

export function recentDatesIso(anchorIso: string, count = 7): string[] {
  const out: string[] = [];
  for (let i = count - 1; i >= 0; i -= 1) {
    out.push(shiftIsoDate(anchorIso, -i));
  }
  return out;
}

export function planColor(catId: string, plans: PlanDto[]): string {
  if (catId === "unidentified" || catId === "category:未识别") return "var(--amber)";
  if (catId === "blacklisted" || catId === "category:仅计时（黑名单）") return "var(--slate)";
  const idx = plans.findIndex((p) => p.id === catId);
  if (idx >= 0) return PLAN_COLORS[idx % PLAN_COLORS.length];
  return "var(--slate)";
}

export function planToneClass(catId: string, plans: PlanDto[]): string {
  if (catId === "unidentified" || catId === "category:未识别") return "tone-amber";
  if (catId === "blacklisted" || catId === "category:仅计时（黑名单）") return "tone-slate";
  const idx = plans.findIndex((p) => p.id === catId);
  if (idx >= 0) return PLAN_TONE_CLASSES[idx % PLAN_TONE_CLASSES.length];
  return "tone-slate";
}

export function blockPrimaryMeta(
  block: BuiltBlockDto,
  activities: ActivityBreakdownItemDto[]
): BlockMeta {
  const matchedAct = activities.find(
    (a) => a.block_key === block.block_key || a.block_keys?.includes(block.block_key)
  );
  const primary = block.attributions[0];
  const app = matchedAct?.app ?? (block.is_blacklisted ? "隐私应用" : "桌面活动");

  if (block.is_blacklisted) {
    return {
      catId: "blacklisted",
      catLabel: "仅计时（黑名单）",
      app,
      title: "黑名单隐私时段（仅记录时长）",
      summary: null,
      evidence: "命中本地隐私黑名单或处于仅计时状态，未采集窗口标题与内容。",
      status: "blacklisted",
      isUserCorrected: false,
      isEditable: false,
    };
  }

  const summary = primary?.summary?.trim() || null;

  const isUnidentified =
    Boolean(block.unidentified) || !primary || primary.plan_id === "unidentified";
  if (isUnidentified) {
    return {
      catId: "unidentified",
      catLabel: "待归类",
      app,
      title: matchedAct?.detail ?? summary ?? primary?.evidence ?? "未匹配规则活动",
      summary,
      evidence: primary?.evidence ?? "规则置信度不足，等待你确认或归类。",
      status: "unidentified",
      isUserCorrected: false,
      isEditable: true,
    };
  }

  const rawTitle = matchedAct?.detail?.trim() || "";
  const isGenericTitle = !rawTitle || rawTitle === primary.plan_name || rawTitle === app;

  return {
    catId: primary.plan_id,
    catLabel: primary.plan_name,
    app,
    title: isGenericTitle && summary ? summary : rawTitle || primary.plan_name,
    summary,
    evidence: primary.evidence,
    status: primary.status,
    isUserCorrected: primary.source === "user_correction",
    isEditable: true,
  };
}

export function computeDayWindow(blocks: BuiltBlockDto[]): {
  startHour: number;
  endHour: number;
  startMin: number;
  endMin: number;
} {
  const active = blocks.filter((b) => !b.is_idle);
  if (active.length === 0) {
    return { startHour: 9, endHour: 18, startMin: 9 * 60, endMin: 18 * 60 + 30 };
  }
  const mins = active.map((b) => minuteOfDay(b.start_utc_ms));
  const maxEnds = active.map((b) => minuteOfDay(b.end_utc_ms));
  const earliest = Math.min(...mins);
  const latest = Math.max(...maxEnds);
  const startHour = Math.min(9, Math.floor(earliest / 60));
  const endHour = Math.min(24, Math.max(startHour + 4, Math.ceil(latest / 60) + 1));
  return {
    startHour,
    endHour,
    startMin: startHour * 60,
    endMin: Math.max(endHour * 60, latest + 15),
  };
}

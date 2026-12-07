import type {
  BuiltBlockDto,
  DailySummaryDto,
  PlanDto,
  TodoDto,
  WidgetStateDto,
} from "../../types/ledger";

export type WidgetConceptId = string;

export type DesktopDockMode = "free" | "edge_dock" | "top_island" | "hotkey_only";

export interface DockModeMeta {
  id: DesktopDockMode;
  label: string;
  shortDesc: string;
}

export const DOCK_MODES: DockModeMeta[] = [
  { id: "top_island", label: "顶部胶囊", shortDesc: "平时收成细条，悬停展开查看今日进度" },
  { id: "free", label: "桌面悬浮窗", shortDesc: "置顶悬浮，可拖到任意位置并记住坐标" },
  { id: "hotkey_only", label: "默认隐藏", shortDesc: "桌面零遮挡，需要时按 Alt + D 呼出" },
];

const DOCK_STORAGE_KEY = "dg_dock_mode";

export function loadSavedDockMode(): DesktopDockMode {
  try {
    const raw = window.localStorage.getItem(DOCK_STORAGE_KEY);
    if (raw === "top_island" || raw === "free" || raw === "hotkey_only") {
      return raw;
    }
    if (raw === "edge_dock") return "top_island";
  } catch {
    // Ignore storage access errors.
  }
  return "top_island";
}

export function saveDockMode(mode: DesktopDockMode): void {
  try {
    window.localStorage.setItem(DOCK_STORAGE_KEY, mode);
  } catch {
    // Ignore storage access errors.
  }
}

export interface WidgetConceptProps {
  summary: DailySummaryDto;
  blocks: BuiltBlockDto[];
  plans: PlanDto[];
  todos: TodoDto[];
  widget: WidgetStateDto;
  onCorrectBlock: (blockKey: string, planId: string) => void;
  onAddTodo: (title: string, planId: string | null) => void;
  onToggleTodo: (todoId: string) => void;
  onOpenMainPanel?: () => void;
  onDrawerOpenChange?: (open: boolean) => void;
}

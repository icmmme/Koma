export type AttributionStatus = "tentative" | "final";

export type AttributionSource =
  | "rule"
  | "cache"
  | "lexical_match"
  | "text_llm"
  | "vision_llm"
  | "user_correction";

export type OutboundPrivacyLevel = "local_only" | "text_only" | "allow_screenshots";
export type RuleCacheStatus = "candidate" | "active" | "blacklisted";

export interface DailySummaryDto {
  date: string;
  total_ms: number;
  identified_ms: number;
  unidentified_ms: number;
  blacklisted_ms: number;
  possible_idle_ms: number;
  tentative_ms: number;
  by_category: Record<string, number>;
}

export interface AttributionDto {
  plan_id: string;
  plan_name: string;
  duration_ms: number;
  status: AttributionStatus;
  source: AttributionSource;
  confidence: number;
  evidence: string;
  summary?: string | null;
}

export interface InterleaveTagDto {
  label: string;
  duration_ms: number;
  switch_count: number;
}

export interface BuiltBlockDto {
  block_key: string;
  start_utc_ms: number;
  end_utc_ms: number;
  duration_ms: number;
  attributions: AttributionDto[];
  interleave_summary: InterleaveTagDto[];
  segment_count: number;
  is_idle?: boolean;
  is_blacklisted?: boolean;
  unidentified?: boolean;
}

export interface PlanDto {
  id: string;
  name: string;
  description: string;
  keywords: string[];
  repos: string[];
  domains: string[];
  today_ms: number;
  total_ms: number;
  daily_target_ms?: number | null;
}

export interface TodoDto {
  id: string;
  title: string;
  due_date: string | null;
  plan_id: string | null;
  completed: boolean;
}

export interface RuleCacheEntryDto {
  feature_key: string;
  plan_id: string;
  source: AttributionSource;
  hit_count: number;
  status: RuleCacheStatus;
}

export interface OutboundLogDto {
  id: string;
  utc_ms: number;
  time_range: string;
  model: string;
  mode: "text" | "vision";
  tokens: number;
  estimated_cost_cny: number;
  apps: string[];
  hints: string[];
  redacted_items: string[];
  redacted_payload: string;
  result_summary: string;
}

export interface ActivityBreakdownItemDto {
  id: string;
  app: string;
  detail: string;
  duration_ms: number;
  plan_id: string;
  plan_name: string;
  block_key: string;
  block_keys?: string[];
  is_unidentified?: boolean;
}

export interface HeatmapDayDto {
  date: string; // YYYY-MM-DD
  total_ms: number;
  by_plan: Record<string, number>;
}

export interface CloudSyncResultDto {
  ok: boolean;
  synced_segments: number;
  message: string;
}

export interface PrivacySettingsDto {
  outbound_level: OutboundPrivacyLevel;
  blacklist_processes: string[];
  blacklist_keywords: string[];
  text_model_base_url: string;
  text_model_name: string;
  vision_model_base_url: string;
  vision_model_name: string;
  retention_days: number;
  idle_timeout_minutes?: number;
  launch_at_startup?: boolean;
  ai_descriptions_enabled?: boolean;
  has_text_api_key?: boolean;
  text_api_key_hint?: string;
  has_vision_api_key?: boolean;
  vision_api_key_hint?: string;
  cloud_sync_enabled?: boolean;
  cloud_sync_url?: string;
  cloud_device_id?: string;
  cloud_device_name?: string;
  cloud_include_titles?: boolean;
  has_cloud_sync_token?: boolean;
  cloud_sync_token_hint?: string;
}

export interface WidgetStateDto {
  current_label: string;
  current_status: AttributionStatus | "blacklisted";
  segment_duration_ms: number;
  today_total_ms: number;
  top_plans: Array<{ id: string; name: string; today_ms: number }>;
  darkroom_remaining_ms?: number;
}

export interface AppSnapshot {
  summary: DailySummaryDto;
  blocks: BuiltBlockDto[];
  plans: PlanDto[];
  todos: TodoDto[];
  rule_cache: RuleCacheEntryDto[];
  outbound_logs: OutboundLogDto[];
  activities: ActivityBreakdownItemDto[];
  heatmap: HeatmapDayDto[];
  settings: PrivacySettingsDto;
  widget: WidgetStateDto;
}

export function formatDurationMs(ms: number): string {
  const totalSecs = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSecs / 3600);
  const mins = Math.floor((totalSecs % 3600) / 60);
  const secs = totalSecs % 60;
  if (hours > 0) {
    return `${hours}h ${String(mins).padStart(2, "0")}m`;
  }
  if (mins > 0) {
    return `${mins}m`;
  }
  return `${secs}s`;
}

export function formatDurationZh(ms: number): {
  hours: number;
  mins: number;
  text: string;
} {
  const totalMins = Math.max(0, Math.round(ms / 60_000));
  const hours = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  const text = hours > 0 ? `${hours}时 ${mins}分` : `${mins}分`;
  return { hours, mins, text };
}

export function formatMinutesZh(ms: number): string {
  const totalMins = Math.max(0, Math.round(ms / 60_000));
  return `${totalMins} 分钟`;
}

export function formatShortDate(dateIso: string): string {
  const parts = dateIso.split("-");
  if (parts.length === 3) {
    return `${Number(parts[1])} / ${Number(parts[2])}`;
  }
  return dateIso;
}

export function formatLocalTime(utcMs: number): string {
  const d = new Date(utcMs);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function sourceLabel(source: AttributionSource): string {
  switch (source) {
    case "rule":
      return "规则";
    case "cache":
      return "缓存";
    case "lexical_match":
      return "词面匹配";
    case "text_llm":
      return "文本模型";
    case "vision_llm":
      return "视觉模型";
    case "user_correction":
      return "用户修正";
  }
}

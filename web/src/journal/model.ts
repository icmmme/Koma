import type { JournalStatus, LocalJournalDay } from "../types/journal";
import type { DeviceStatusDto, HealthSummaryDto, MonitorActivityItemDto, MonitorDayDto, SwimlaneRowDto } from "../types/monitor";
import { activityName, appBreakdown, dayHours, isActivityDevice, selectActivity, summarizeDay } from "../../../shared/activity.mjs";
export { appDisplayName, isActivityDevice } from "../../../shared/activity.mjs";

export type JournalBundle = { source: "live" | "local"; day: MonitorDayDto };

export const HOUR_MS = 3_600_000;
export const hours = Array.from({ length: 24 }, (_, hour) => hour);
export const hourLabel = (hour: number) => String(hour).padStart(2, "0") + ":00";

export function shiftIsoDate(date: string, days: number): string {
  const value = new Date(`${date}T12:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

export function dateInZone(timestamp: number, tz: string): string {
  const parts = new Intl.DateTimeFormat("en", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(timestamp);
  const part = (type: string) => parts.find((item) => item.type === type)?.value;
  return [part("year"), part("month"), part("day")].join("-");
}

export function journalClock(tz: string) {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });
}

export function measurementTime(timestamp: number, date: string, clock: Intl.DateTimeFormat): string {
  const recordedDate = dateInZone(timestamp, clock.resolvedOptions().timeZone);
  const time = clock.format(timestamp);
  if (recordedDate === date) return time;
  const [, month, day] = recordedDate.split("-").map(Number);
  return `${month}/${day} ${time}`;
}

export function timelineScale(date: string, tz: string) {
  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  });
  return (timestamp: number) => {
    const parts = Object.fromEntries(time.formatToParts(timestamp).map(({ type, value }) => [type, value]));
    const localDate = [parts.year, parts.month, parts.day].join("-");
    if (localDate !== date) return localDate < date ? 0 : 24;
    return Number(parts.hour) + Number(parts.minute) / 60
      + (Number(parts.second) + (timestamp % 1000) / 1000) / 3600;
  };
}

export function durationLabel(ms: number): string {
  if (ms <= 0) return "0 分";
  const minutes = Math.floor(ms / 60_000);
  if (minutes === 0) return "不足 1 分";
  const remaining = minutes % 60;
  if (minutes < 60) return `${remaining} 分`;
  return `${Math.floor(minutes / 60)} 小时${remaining ? ` ${remaining} 分` : ""}`;
}

export type JournalEntry = {
  id: string;
  start: number;
  end: number;
  name: string;
  detail: string;
  device: string;
  platform: string;
  kind: "active" | "idle" | "point";
};

export function journalEntries(items: MonitorActivityItemDto[], lanes: SwimlaneRowDto[]): JournalEntry[] {
  const points = lanes.flatMap((lane) => lane.point_events.map<JournalEntry>((entry) => ({
    id: `point-${lane.device_id}-${entry.id}`,
    start: entry.utc_ms,
    end: entry.utc_ms,
    name: entry.label || entry.kind,
    detail: entry.detail,
    device: deviceDisplayName(lane.device_id, lane.name),
    platform: lane.platform,
    kind: "point",
  })));
  const activities = items.map<JournalEntry>((item) => ({
    id: `activity-${item.device_id}-${item.id}`,
    start: item.start_utc_ms,
    end: item.end_utc_ms,
    name: activityName(item),
    detail: item.is_blacklisted ? "" : item.title,
    device: deviceDisplayName(item.device_id, item.device_name),
    platform: item.platform,
    kind: item.is_idle ? "idle" : "active",
  }));
  return [...activities, ...points].sort((a, b) => b.start - a.start);
}

export function usableSteps(health: HealthSummaryDto): boolean {
  return health.steps > 0 || Object.keys(health.hourly_steps).length > 0;
}

export function hourlyStepCounts(health: HealthSummaryDto) {
  return hours.map((hour) => health.hourly_steps[hourLabel(hour).slice(0, 2)] ?? health.hourly_steps[hour]);
}

export function deviceDisplayName(deviceId: string, name: string): string {
  return name.trim() || deviceId;
}

export function journalSelection(day: MonitorDayDto, deviceId: string, hour: number | null) {
  const lanes = day.swimlanes.filter(lane => isActivityDevice(lane) && (!deviceId || lane.device_id === deviceId));
  const items = lanes.flatMap(lane => lane.segments);
  if (hour !== null) return { lanes, ...selectActivity(items, dayHours(day.date, day.tz), hour) };
  // Older services may only supply the top few applications.
  const breakdown = !deviceId && day.activity_stats ? day.app_breakdown : appBreakdown(items);
  return { lanes, items, breakdown };
}

function emptyHealth(date: string): HealthSummaryDto {
  return {
    date, steps: 0, hourly_steps: {}, hr_latest: null, hr_latest_utc_ms: null,
    hr_min: null, hr_max: null, hr_avg: null, hr_resting: null, hr_buckets: [],
    spo2_latest: null, spo2_utc_ms: null, stress_latest: null, distance_m: null,
    active_calories: null, band_battery_pct: null, band_updated_utc_ms: null,
    awake_status: "unknown", sleep: null,
  };
}

export function localJournal(snapshot: LocalJournalDay, status: JournalStatus): JournalBundle {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const { settings, collector } = status;
  const { current, date, first_date, last_date } = snapshot;
  const device: DeviceStatusDto = {
    device_id: settings.cloud_device_id || "local",
    name: settings.cloud_device_name || "本机", platform: "Windows",
    online: collector?.status === "running", last_seen_utc_ms: collector?.last_signal_ms ?? 0,
    battery_pct: null, is_charging: false, current_app: current?.app_name ?? "",
    current_title: current?.title ?? "", is_idle: current?.is_idle ?? false,
    status: collector?.status ?? "", today_duration_ms: 0,
  };
  const items = snapshot.segments.map<MonitorActivityItemDto>((s) => {
    const duration_ms = s.end_utc_ms - s.start_utc_ms;
    return {
      ...s, duration_ms, id: String(s.start_utc_ms), device_id: device.device_id,
      device_name: device.name, platform: device.platform, hour: new Date(s.start_utc_ms).getHours(),
    };
  });
  const { segments, activity_stats, app_breakdown } = summarizeDay(items, dayHours(date, tz));
  device.today_duration_ms = activity_stats.device_total_ms;
  return {
    source: "local",
    day: {
      date, tz, mode: "private", generated_utc_ms: Date.now(), selected_device_id: null,
      devices: [device], health: emptyHealth(date), locations: [], location_redacted: false,
      swimlanes: [{ device_id: device.device_id, name: device.name, platform: device.platform, segments, point_events: [] }],
      activity_stats, app_breakdown,
      stats: {
        day_total_ms: activity_stats.device_total_ms, overlap_note: false, first_date, last_date,
        span_days: first_date ? Math.round((Date.parse(last_date) - Date.parse(first_date)) / 86_400_000) + 1 : 0,
      },
    },
  };
}

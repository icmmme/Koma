import type { AppSnapshot } from "../types/ledger";
import type {
  DeviceStatusDto,
  HealthSummaryDto,
  LocationLogDto,
  MonitorActivityItemDto,
  MonitorBundle,
  PointEventDto,
  SwimlaneRowDto,
} from "../types/monitor";

export type JournalBundle = Omit<MonitorBundle, "source"> & {
  source: MonitorBundle["source"] | "local";
};

export const HOUR_MS = 3_600_000;
export const hours = Array.from({ length: 24 }, (_, hour) => hour);
export const hourLabel = (hour: number) => String(hour).padStart(2, "0") + ":00";
const demoTz = "Asia/Shanghai";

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

const appNameAliases: Record<string, string> = {
  msedge: "Microsoft Edge",
  chrome: "Google Chrome",
  ego: "ego lite",
  code: "Visual Studio Code",
  explorer: "文件资源管理器",
  snippingtool: "截图工具",
  "clash-verge": "Clash Verge",
  wechat: "微信",
  weixin: "微信",
  dingtalk: "钉钉",
  feishu: "飞书",
  lark: "Lark",
  wps: "WPS Office",
  "com.tencent.mm": "微信",
  "tv.danmaku.bili": "哔哩哔哩",
  "com.eg.android.alipaygphone": "支付宝",
  "com.ss.android.ugc.aweme": "抖音",
  "com.xingin.xhs": "小红书",
};

export function appDisplayName(rawName: string): string {
  const trimmed = rawName.trim();
  if (!trimmed) return "";
  const stripped = trimmed.replace(/\.(exe|app|lnk|msi)$/i, "");
  return appNameAliases[stripped.toLowerCase()] ?? stripped;
}

export function appBreakdown(items: MonitorActivityItemDto[]) {
  const grouped = new Map<string, number>();
  let total = 0;
  for (const item of items) {
    if (item.is_idle || item.duration_ms <= 0) continue;
    const app = appDisplayName(item.app_name || "应用活动");
    grouped.set(app, (grouped.get(app) ?? 0) + item.duration_ms);
    total += item.duration_ms;
  }
  return [...grouped].map(([app_name, duration_ms]) => ({
    app_name, duration_ms, pct: Math.round(duration_ms / total * 100),
  })).sort((a, b) => b.duration_ms - a.duration_ms);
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
    name: appDisplayName(item.app_name || "应用活动"),
    detail: item.title,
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

export function isActivityDevice(device: { platform?: string }): boolean {
  const platform = (device.platform ?? "").trim().toLowerCase();
  return !/^(band|watch|wearable|手环)$/.test(platform);
}

export function deviceDisplayName(deviceId: string, name: string): string {
  const id = deviceId.trim().toLowerCase();
  const raw = name.trim();
  if (id === "win-laptop-5pno4sj7" || raw === "LAPTOP-5PNO4SJ7") return "我的电脑";
  if (id === "android-pgw110" || raw === "PGW110") return "我的手机";
  return raw || deviceId;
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

function makeBundle(
  source: "local" | "demo", date: string, tz: string,
  devices: DeviceStatusDto[], swimlanes: SwimlaneRowDto[],
  health: HealthSummaryDto, firstDate: string, lastDate: string,
  locations: LocationLogDto[] = [],
): JournalBundle {
  const now = Date.now();
  const items = swimlanes.flatMap((lane) => lane.segments)
    .sort((a, b) => b.start_utc_ms - a.start_utc_ms);
  const breakdown = appBreakdown(items);
  const dayTotal = items.reduce((sum, item) => sum + (item.is_idle ? 0 : item.duration_ms), 0);
  const isDemo = source === "demo";
  const shared = {
    mode: "private" as const, date, tz, generated_utc_ms: now, devices,
    health, app_breakdown: breakdown,
  };
  return {
    source,
    overview: {
      ...shared,
      stats: {
        total_devices: devices.length, online_devices: devices.filter((device) => device.online).length,
        day_total_ms: dayTotal, overlap_note: isDemo,
        span_days: firstDate ? Math.round((Date.parse(lastDate) - Date.parse(firstDate)) / 86_400_000) + 1 : 0,
        first_date: firstDate, last_date: lastDate,
      },
      recent_activities: items.slice(0, 20),
    },
    day: {
      ...shared, selected_device_id: null, swimlanes, locations, location_redacted: false,
      hourly_activities: hours.flatMap((hour) => {
        const group = items.filter((item) => item.hour === hour);
        return group.length ? [{
          hour, items: group, total_ms: group.reduce((sum, item) => sum + item.duration_ms, 0),
        }] : [];
      }),
    },
  };
}

export function localJournal(snapshot: AppSnapshot, date: string): JournalBundle {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const settings = snapshot.settings;
  const device: DeviceStatusDto = {
    device_id: settings.cloud_device_id || "local",
    name: settings.cloud_device_name || "本机", platform: "Windows", online: true,
    last_seen_utc_ms: Date.now(), battery_pct: null, is_charging: false,
    current_app: "", current_title: "", is_idle: false, status: "",
    today_duration_ms: snapshot.summary.date === date ? snapshot.summary.total_ms : 0,
  };
  const apps = new Map<string, { app: string; detail: string }>();
  for (const item of snapshot.activities) {
    for (const key of item.block_keys ?? [item.block_key]) {
      if (!apps.has(key)) apps.set(key, item);
    }
  }
  const scale = timelineScale(date, tz);
  const segments = snapshot.summary.date === date ? snapshot.blocks.map((block) => {
    const isPrivate = Boolean(block.is_blacklisted);
    const app = apps.get(block.block_key);
    return {
      id: block.block_key, device_id: device.device_id, device_name: device.name,
      platform: device.platform, start_utc_ms: block.start_utc_ms, end_utc_ms: block.end_utc_ms,
      duration_ms: block.duration_ms, hour: Math.min(23, Math.floor(scale(block.start_utc_ms))),
      app_name: isPrivate ? "仅计时" : block.is_idle ? "空闲" : app?.app || "桌面活动",
      title: isPrivate ? "" : app?.detail ?? "", category: "",
      plan_name: block.attributions[0]?.plan_name ?? "",
      is_idle: Boolean(block.is_idle), is_blacklisted: isPrivate,
    };
  }) : [];
  const recordedDates = snapshot.heatmap.filter((day) => day.total_ms > 0).map((day) => day.date).sort();
  return makeBundle("local", date, tz, [device], [{ ...device, segments, point_events: [] }],
    emptyHealth(date), recordedDates[0] ?? "", recordedDates.at(-1) ?? "");
}

const sampleDevices = [
  { id: "mac", name: "MacBook Air M5", platform: "Mac", battery: 82, app: "Codex" },
  { id: "phone", name: "我的手机", platform: "Android", battery: 73, app: "微信" },
];

type SampleSegment = [start: number, end: number, app: string, title?: string];
const laptopSample: SampleSegment[] = [
  [0, 0.48, "Google Chrome"], [0.49, 1.18, "Codex"], [1.18, 1.62, "Google Chrome"],
  [1.64, 2.92, "Visual Studio Code"], [2.95, 3.44, "Codex"], [3.48, 9.7, "空闲"],
  [9.7, 10.22, "Microsoft Edge"], [10.25, 11.9, "空闲"],
  [12.35, 12.87, "Codex"], [12.89, 13.21, "ChatGPT"], [13.23, 13.78, "Visual Studio Code"],
  [13.8, 14.19, "空闲"], [14.19, 15.22, "Visual Studio Code"], [15.25, 15.51, "Google Chrome"],
  [15.54, 16.26, "Codex"], [16.28, 16.44, "Microsoft Edge"], [16.52, 16.82, "Codex"],
  [16.85, 17.18, "Google Chrome"], [17.18, 17.42, "ChatGPT", "整理界面设计思路"],
  [17.42, 17.65, "Microsoft Edge", "查阅界面参考"], [17.65, 17.9, "Codex", "Koma · 日记界面"],
];
const phoneSample: SampleSegment[] = [
  [0.1, 1.05, "空闲"], [1.08, 1.3, "微信"], [1.32, 3.62, "空闲"],
  [3.68, 4.22, "哔哩哔哩"], [4.26, 11.9, "空闲"], [12.17, 12.93, "哔哩哔哩"],
  [12.96, 13.5, "空闲"], [13.52, 14.08, "微信"], [14.15, 14.37, "微信"],
  [14.39, 15.2, "哔哩哔哩"], [15.21, 15.78, "空闲"], [15.8, 16.1, "微信"],
  [16.15, 16.4, "空闲"], [16.62, 16.8, "微信"], [16.85, 17.03, "空闲"],
  [17.07, 17.26, "微信"], [17.48, 17.58, "微信"],
];

export function demoJournal(date: string): JournalBundle {
  const now = Date.now();
  const today = dateInZone(now, demoTz);
  const dayStart = Date.parse(date + "T00:00:00+08:00");
  const delta = (Date.parse(today) - Date.parse(date)) / 86_400_000;
  const hasRecords = delta >= 0 && delta <= 13;
  const variation = delta % 3 * 0.17;
  const at = (hour: number) => Math.round(dayStart + hour * HOUR_MS);
  const devices: DeviceStatusDto[] = sampleDevices.map((device, index) => ({
    device_id: device.id, name: device.name, platform: device.platform, online: index < 2,
    last_seen_utc_ms: now - (index < 2 ? index * 50_000 : index * 2 * 86_400_000),
    battery_pct: device.battery, is_charging: device.id === "phone", current_app: device.app,
    current_title: "", is_idle: false, status: "", today_duration_ms: 0,
  }));
  const swimlanes = devices.map((device, index) => {
    const samples = index === 0 ? laptopSample : index === 1 ? phoneSample : [];
    const segments = hasRecords ? samples.map(([start, end, app, title], itemIndex) => ({
      id: `${device.device_id}-${itemIndex}`, device_id: device.device_id, device_name: device.name,
      platform: device.platform, start_utc_ms: at(start + variation), end_utc_ms: at(end + variation),
      duration_ms: Math.round((end - start) * HOUR_MS), hour: Math.floor(start + variation),
      app_name: app, title: title ?? "", category: "", plan_name: "",
      is_idle: app === "空闲", is_blacklisted: false,
    })) : [];
    device.today_duration_ms = segments.reduce((sum, item) => sum + (item.is_idle ? 0 : item.duration_ms), 0);
    const points: PointEventDto[] = hasRecords && index === 1 ? [15.47, 16.48, 17.22].map((hour, idx) => ({
      id: `point-${idx}`, device_id: device.device_id, utc_ms: at(hour + variation),
      kind: "activity", label: ["通知", "相机", "设备解锁"][idx], detail: "",
    })) : [];
    return { ...device, segments, point_events: points };
  });
  const health = emptyHealth(date);
  if (hasRecords) {
    const hourlySteps = { 2: 68, 3: 214, 4: 53, 8: 97, 9: 310, 11: 115, 12: 86, 13: 133, 14: 89, 15: 405, 16: 128, 17: 74 + delta * 15 };
    Object.assign(health, {
      steps: Object.values(hourlySteps).reduce((sum, value) => sum + value, 0), hourly_steps: hourlySteps,
      hr_latest: 72, hr_latest_utc_ms: at(17.53), hr_min: 48, hr_max: 112, hr_avg: 69,
      hr_resting: 58, spo2_latest: 97, spo2_utc_ms: at(17.53), stress_latest: 47, distance_m: 1280,
      band_battery_pct: 86, band_updated_utc_ms: at(17.53), awake_status: "awake",
      sleep: { duration_min: 409, deep_min: 81, light_min: 236, rem_min: 92, awake_min: 33,
        start_utc_ms: at(5 + 2 / 60), end_utc_ms: at(12.4), score: 82 },
      hr_buckets: hours.slice(0, 18).map((hour) => ({
        bucket_utc_ms: at(hour), latest_bpm: 56 + hour % 5 * 5, avg_bpm: 56 + hour % 5 * 5,
        min_bpm: 51, max_bpm: 85,
      })),
    } satisfies Partial<HealthSummaryDto>);
  }
  const firstDate = dateInZone(now - 13 * 86_400_000, demoTz);
  const locations: LocationLogDto[] = hasRecords ? [
    { id: "demo-location-1", device_id: "phone", utc_ms: at(16 + 25 / 60),
      place_name: "滨江步道", redacted_area: "上海市 · 浦东新区", lat: 31.23312, lng: 121.52420, accuracy_m: 38 },
    { id: "demo-location-2", device_id: "phone", utc_ms: at(14 + 12 / 60),
      place_name: "", redacted_area: "上海市 · 徐汇区", lat: null, lng: null, accuracy_m: null },
    { id: "demo-location-3", device_id: "phone", utc_ms: at(10 + 7 / 60),
      place_name: "31.2123, 121.4405", redacted_area: "", lat: 31.2123, lng: 121.4405, accuracy_m: 50 },
  ] : [];
  return makeBundle("demo", date, demoTz, devices, swimlanes, health, firstDate, today, locations);
}


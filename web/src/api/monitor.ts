import type {
  DeviceStatusDto,
  HealthSummaryDto,
  LocationLogDto,
  MonitorActivityItemDto,
  MonitorBundle,
  MonitorDayDto,
  MonitorOverviewDto,
  MonitorViewMode,
  PointEventDto,
} from "../types/monitor";

const CLOUD_URL_KEY = "koma_cloud_api_url";
const PRIVATE_TOKEN_KEY = "koma_private_view_token";
const VIEW_MODE_KEY = "koma_monitor_view_mode";

export function loadSavedCloudUrl(): string {
  try {
    const params = new URLSearchParams(window.location.search);
    const paramUrl = params.get("api")?.trim();
    if (paramUrl) return paramUrl.replace(/\/+$/, "");
    const stored = window.localStorage.getItem(CLOUD_URL_KEY)?.trim();
    if (stored) return stored.replace(/\/+$/, "");
  } catch {
    // ignore storage errors
  }
  const envUrl = (import.meta as { env?: Record<string, string | undefined> }).env
    ?.VITE_CLOUD_API_URL;
  return (envUrl ?? "").trim().replace(/\/+$/, "");
}

export function saveCloudUrl(url: string): void {
  try {
    const clean = url.trim().replace(/\/+$/, "");
    if (clean) window.localStorage.setItem(CLOUD_URL_KEY, clean);
    else window.localStorage.removeItem(CLOUD_URL_KEY);
  } catch {
    // ignore storage errors
  }
}

export function loadSavedPrivateToken(): string {
  try {
    return window.localStorage.getItem(PRIVATE_TOKEN_KEY)?.trim() ?? "";
  } catch {
    return "";
  }
}

export function savePrivateToken(token: string): void {
  try {
    const clean = token.trim();
    if (clean) window.localStorage.setItem(PRIVATE_TOKEN_KEY, clean);
    else window.localStorage.removeItem(PRIVATE_TOKEN_KEY);
  } catch {
    // ignore storage errors
  }
}

export function loadSavedViewMode(): MonitorViewMode {
  try {
    return window.localStorage.getItem(VIEW_MODE_KEY) === "private" ? "private" : "public";
  } catch {
    return "public";
  }
}

export function saveViewMode(mode: MonitorViewMode): void {
  try {
    window.localStorage.setItem(VIEW_MODE_KEY, mode);
  } catch {
    // ignore storage errors
  }
}

function dayAtMs(dateIso: string, hour: number, minute = 0): number {
  const [y, m, d] = dateIso.split("-").map(Number);
  return new Date(y || 2026, (m || 1) - 1, d || 1, hour, minute, 0, 0).getTime();
}

export function buildDemoMonitorBundle(
  dateIso: string,
  mode: MonitorViewMode,
  selectedDeviceId: string | null
): MonitorBundle {
  const now = Date.now();
  const isPrivate = mode === "private";
  const tz = "Asia/Shanghai";

  const winSegments: Array<{
    h1: number;
    m1: number;
    h2: number;
    m2: number;
    app: string;
    title: string;
    plan: string;
    idle?: boolean;
    blacklisted?: boolean;
  }> = [
    { h1: 9, m1: 12, h2: 10, m2: 40, app: "Code.exe", title: "koma - cloud/src/index.ts", plan: "个人产品" },
    { h1: 10, m1: 40, h2: 10, m2: 52, app: "空闲", title: "", plan: "休息", idle: true },
    { h1: 10, m1: 52, h2: 11, m2: 45, app: "msedge.exe", title: "Cloudflare D1 文档与 Wrangler", plan: "个人产品" },
    { h1: 11, m1: 45, h2: 12, m2: 5, app: "1password.exe", title: "Vault - Bank", plan: "Vault", blacklisted: true },
    { h1: 14, m1: 5, h2: 16, m2: 15, app: "Code.exe", title: "MonitorHubView.tsx - 24h 泳道实现", plan: "个人产品" },
    { h1: 16, m1: 15, h2: 16, m2: 32, app: "空闲", title: "", plan: "休息", idle: true },
    { h1: 19, m1: 20, h2: 20, m2: 35, app: "Weixin.exe", title: "产品进度沟通群", plan: "沟通协作" },
  ];

  const androidSegments: Array<{
    h1: number;
    m1: number;
    h2: number;
    m2: number;
    app: string;
    title: string;
    plan: string;
    idle?: boolean;
  }> = [
    { h1: 7, m1: 25, h2: 7, m2: 48, app: "小米健康 / 睡眠同步", title: "晨起查看昨晚睡眠评分", plan: "日常与健康" },
    { h1: 8, m1: 15, h2: 8, m2: 50, app: "小红书", title: "桌面效率看板设计灵感", plan: "调研阅读" },
    { h1: 12, m1: 15, h2: 12, m2: 45, app: "哔哩哔哩", title: "午休视频放松", plan: "休闲" },
    { h1: 18, m1: 10, h2: 18, m2: 42, app: "网易云音乐", title: "通勤歌单播放中", plan: "通勤" },
    { h1: 21, m1: 5, h2: 21, m2: 40, app: "微信读书", title: "《Designing Data-Intensive Applications》", plan: "学习充电" },
  ];

  const mapItem = (
    deviceId: string,
    deviceName: string,
    platform: string,
    s: (typeof winSegments)[number]
  ): MonitorActivityItemDto => {
    const start = dayAtMs(dateIso, s.h1, s.m1);
    const end = dayAtMs(dateIso, s.h2, s.m2);
    const blacklisted = Boolean(s.blacklisted);
    return {
      id: `${deviceId}:${start}`,
      device_id: deviceId,
      device_name: deviceName,
      platform,
      start_utc_ms: start,
      end_utc_ms: end,
      duration_ms: Math.max(0, end - start),
      hour: s.h1,
      app_name: blacklisted && !isPrivate ? "私密活动" : s.app,
      title: isPrivate && !blacklisted ? s.title : "",
      category: s.idle ? "可能空闲" : "已记录",
      plan_name: blacklisted && !isPrivate ? "私密活动" : s.plan,
      is_idle: Boolean(s.idle),
      is_blacklisted: blacklisted,
    };
  };

  const allWinItems = winSegments.map((s) => mapItem("win-thinkbook", "ThinkBook 16+", "windows", s));
  const allAndroidItems = androidSegments.map((s) =>
    mapItem("android-phone", "主力安卓机", "android", s)
  );

  const devices: DeviceStatusDto[] = [
    {
      device_id: "win-thinkbook",
      name: "ThinkBook 16+",
      platform: "windows",
      online: true,
      last_seen_utc_ms: now - 25_000,
      battery_pct: 86,
      is_charging: true,
      current_app: "Code.exe",
      current_title: isPrivate ? "MonitorHubView.tsx - 24h 泳道" : "",
      is_idle: false,
      status: "online",
      today_duration_ms: allWinItems.filter((i) => !i.is_idle).reduce((s, i) => s + i.duration_ms, 0),
    },
    {
      device_id: "android-phone",
      name: "主力安卓机",
      platform: "android",
      online: true,
      last_seen_utc_ms: now - 90_000,
      battery_pct: 64,
      is_charging: false,
      current_app: "微信读书",
      current_title: isPrivate ? "夜间阅读" : "",
      is_idle: false,
      status: "online",
      today_duration_ms: allAndroidItems.filter((i) => !i.is_idle).reduce((s, i) => s + i.duration_ms, 0),
    },
  ];

  const filteredItems = [...allWinItems, ...allAndroidItems].filter(
    (item) => !selectedDeviceId || item.device_id === selectedDeviceId
  );

  const pointEventsWin: PointEventDto[] = [
    {
      id: "pt-win-1",
      device_id: "win-thinkbook",
      utc_ms: dayAtMs(dateIso, 9, 10),
      kind: "unlock",
      label: "解锁桌面",
      detail: isPrivate ? "指纹登录工作会话" : "",
    },
    {
      id: "pt-win-2",
      device_id: "win-thinkbook",
      utc_ms: dayAtMs(dateIso, 14, 4),
      kind: "unlock",
      label: "午后恢复工作",
      detail: isPrivate ? "打开 Koma 项目" : "",
    },
  ];
  const pointEventsAndroid: PointEventDto[] = [
    {
      id: "pt-and-1",
      device_id: "android-phone",
      utc_ms: dayAtMs(dateIso, 7, 22),
      kind: "wake",
      label: "晨间首次亮屏",
      detail: isPrivate ? "卧室桌面拿起" : "",
    },
    {
      id: "pt-and-2",
      device_id: "android-phone",
      utc_ms: dayAtMs(dateIso, 18, 8),
      kind: "commute",
      label: "地铁通勤出发",
      detail: isPrivate ? "离开公司园区" : "",
    },
  ];

  const hrBuckets = Array.from({ length: 16 }, (_, idx) => {
    const h = 7 + idx;
    const bucketUtc = dayAtMs(dateIso, h, 0);
    const wave = Math.round(68 + Math.sin(idx * 0.7) * 9 + (idx % 3) * 2);
    return {
      bucket_utc_ms: bucketUtc,
      latest_bpm: wave,
      avg_bpm: wave,
      min_bpm: wave - 5,
      max_bpm: wave + 8,
    };
  });

  const health: HealthSummaryDto = {
    date: dateIso,
    steps: 6842,
    hourly_steps: {
      "07": 420,
      "08": 1350,
      "09": 210,
      "12": 840,
      "13": 490,
      "18": 2410,
      "19": 780,
      "21": 342,
    },
    hr_latest: 71,
    hr_latest_utc_ms: now - 180_000,
    hr_min: 55,
    hr_max: 112,
    hr_avg: 73,
    hr_resting: 57,
    hr_buckets: hrBuckets,
    spo2_latest: 98,
    spo2_utc_ms: now - 900_000,
    stress_latest: 36,
    distance_m: 4820,
    active_calories: 248,
    band_battery_pct: 74,
    band_updated_utc_ms: now - 240_000,
    awake_status: "awake",
    sleep: {
      duration_min: 445,
      deep_min: 105,
      light_min: 245,
      rem_min: 95,
      awake_min: 12,
      start_utc_ms: dayAtMs(dateIso, 0, 5) - 10 * 60_000,
      end_utc_ms: dayAtMs(dateIso, 7, 20),
      score: 87,
    },
  };

  const byApp = new Map<string, number>();
  let totalActive = 0;
  for (const item of filteredItems) {
    if (item.is_idle) continue;
    byApp.set(item.app_name, (byApp.get(item.app_name) ?? 0) + item.duration_ms);
    totalActive += item.duration_ms;
  }
  const appBreakdown = [...byApp.entries()]
    .map(([app_name, duration_ms]) => ({
      app_name,
      duration_ms,
      pct: totalActive > 0 ? Math.round((duration_ms / totalActive) * 100) : 0,
    }))
    .sort((a, b) => b.duration_ms - a.duration_ms);

  const hourlyMap = new Map<number, MonitorActivityItemDto[]>();
  for (const item of filteredItems) {
    const list = hourlyMap.get(item.hour) ?? [];
    list.push(item);
    hourlyMap.set(item.hour, list);
  }
  const hourly_activities = [...hourlyMap.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([hour, items]) => ({
      hour,
      total_ms: items.filter((i) => !i.is_idle).reduce((s, i) => s + i.duration_ms, 0),
      items: [...items].sort((a, b) => b.start_utc_ms - a.start_utc_ms),
    }));

  const locations: LocationLogDto[] = isPrivate
    ? [
        {
          id: "loc-1",
          device_id: "android-phone",
          utc_ms: dayAtMs(dateIso, 18, 25),
          lat: 31.2304,
          lng: 121.4737,
          accuracy_m: 18,
          place_name: "静安区 · 下班途中",
          redacted_area: "上海",
        },
        {
          id: "loc-2",
          device_id: "android-phone",
          utc_ms: dayAtMs(dateIso, 9, 5),
          lat: 31.2304,
          lng: 121.4737,
          accuracy_m: 12,
          place_name: "工位桌面",
          redacted_area: "上海",
        },
      ]
    : [];

  const swimlanes = devices
    .filter((d) => !selectedDeviceId || d.device_id === selectedDeviceId)
    .map((d) => ({
      device_id: d.device_id,
      name: d.name,
      platform: d.platform,
      segments: filteredItems.filter((i) => i.device_id === d.device_id),
      point_events:
        d.device_id === "win-thinkbook" ? pointEventsWin : pointEventsAndroid,
    }));

  const overview: MonitorOverviewDto = {
    mode,
    date: dateIso,
    tz,
    generated_utc_ms: now,
    stats: {
      online_devices: 2,
      total_devices: 2,
      day_total_ms: [...allWinItems, ...allAndroidItems]
        .filter((i) => !i.is_idle)
        .reduce((s, i) => s + i.duration_ms, 0),
      overlap_note: true,
      span_days: 14,
      first_date: dateIso,
      last_date: dateIso,
    },
    devices,
    health,
    recent_activities: [...filteredItems].reverse().slice(0, 10),
    app_breakdown: appBreakdown,
  };

  const day: MonitorDayDto = {
    mode,
    date: dateIso,
    tz,
    generated_utc_ms: now,
    selected_device_id: selectedDeviceId,
    devices,
    swimlanes,
    hourly_activities,
    app_breakdown: appBreakdown,
    locations,
    location_redacted: !isPrivate,
    health,
  };

  return { source: "demo", overview, day };
}

export async function fetchMonitorBundle(opts: {
  dateIso: string | null;
  mode: MonitorViewMode;
  deviceId: string | null;
  cloudUrl?: string;
  privateToken?: string;
  signal?: AbortSignal;
}): Promise<MonitorBundle> {
  const baseUrl = (opts.cloudUrl ?? loadSavedCloudUrl()).trim().replace(/\/+$/, "");
  if (!baseUrl) {
    const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" }).format();
    return buildDemoMonitorBundle(opts.dateIso ?? today, opts.mode, opts.deviceId);
  }

  const origin = new URL(baseUrl);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname);
  if (origin.protocol !== "https:" && !(origin.protocol === "http:" && loopback)) {
    throw new Error("监测服务需要 HTTPS");
  }
  const effectiveMode: MonitorViewMode = opts.mode;
  const token = (opts.privateToken ?? loadSavedPrivateToken()).trim();
  const headers: Record<string, string> = {};
  let routePrefix = "/api/public";
  if (effectiveMode === "private") {
    if (!token) {
      throw new Error("进入私人视图需要先填写 Private View Token");
    }
    headers.Authorization = `Bearer ${token}`;
    routePrefix = "/api/private";
  }

  async function read<T>(endpoint: string, date: string | null, deviceId?: string | null): Promise<T> {
    const url = new URL(`${baseUrl}${routePrefix}/${endpoint}`);
    if (date) url.searchParams.set("date", date);
    if (deviceId) url.searchParams.set("device_id", deviceId);
    const response = await fetch(url, {
      headers, signal: opts.signal, credentials: "omit", redirect: "error",
    });
    if (response.status === 401) throw new Error("私密查看凭证无效");
    if (!response.ok) throw new Error(`监测服务暂时无法读取（${response.status}）`);
    return response.json() as Promise<T>;
  }

  const overview = await read<MonitorOverviewDto>("overview", opts.dateIso);
  const day = await read<MonitorDayDto>("day", overview.date, opts.deviceId);
  return { source: "live", overview, day };
}

import type { DatabaseSync } from "node:sqlite";
import { DEFAULT_TIMEZONE, formatLocalDate, formatLocalHour, parseDateDay } from "./tz.ts";
import { dayHours, hourlyActivities, summarizeDay, type ActivityStats } from "../../shared/activity.mjs";

export type ViewMode = "public" | "private";

export interface DeviceStatusView {
  device_id: string;
  name: string;
  platform: string;
  online: boolean;
  last_seen_utc_ms: number;
  battery_pct: number | null;
  is_charging: boolean;
  current_app: string;
  current_title: string;
  is_idle: boolean;
  status: string;
  today_duration_ms: number;
}

export type HeartRateBucketPoint = {
  bucket_utc_ms: number;
  latest_bpm: number;
  avg_bpm: number;
  min_bpm: number;
  max_bpm: number;
};

export type SleepSummaryView = {
  duration_min: number;
  deep_min: number;
  light_min: number;
  rem_min: number;
  awake_min: number;
  start_utc_ms: number;
  end_utc_ms: number;
  score: number;
};

export interface HealthSummaryView {
  date: string;
  steps: number;
  hourly_steps: Record<string, number>;
  hr_latest: number | null;
  hr_latest_utc_ms: number | null;
  hr_min: number | null;
  hr_max: number | null;
  hr_avg: number | null;
  hr_resting: number | null;
  hr_buckets: HeartRateBucketPoint[];
  spo2_latest: number | null;
  spo2_utc_ms: number | null;
  stress_latest: number | null;
  distance_m: number | null;
  active_calories: number | null;
  band_battery_pct: number | null;
  band_updated_utc_ms: number | null;
  awake_status: "awake" | "asleep" | "unknown";
  sleep: SleepSummaryView | null;
}

export interface ActivityItemView {
  id: string;
  device_id: string;
  device_name: string;
  platform: string;
  start_utc_ms: number;
  end_utc_ms: number;
  duration_ms: number;
  hour: number;
  app_name: string;
  title: string;
  category: string;
  is_idle: boolean;
  is_blacklisted: boolean;
}

export type PointEventView = {
  id: string;
  device_id: string;
  utc_ms: number;
  kind: string;
  label: string;
  detail: string;
};

export interface SwimlaneRowView {
  device_id: string;
  name: string;
  platform: string;
  segments: ActivityItemView[];
  point_events: PointEventView[];
}

export interface AppBreakdownView {
  app_name: string;
  duration_ms: number;
  pct: number;
}

export type LocationLogView = {
  id: string;
  device_id: string;
  utc_ms: number;
  lat: number | null;
  lng: number | null;
  accuracy_m: number | null;
  place_name: string;
  redacted_area: string;
};

type RawDeviceRow = {
  device_id: string;
  name: string;
  platform: string;
  last_seen_utc_ms: number;
  battery_pct: number | null;
  is_charging: number;
  current_app: string;
  current_title: string;
  is_idle: number;
  status: string;
};

type RawActivityRow = {
  device_id: string;
  start_utc_ms: number;
  end_utc_ms: number;
  app_name: string;
  title: string;
  category: string;
  is_idle: number;
  is_blacklisted: number;
};

type RawHealthDailyRow = {
  steps: number;
  hourly_steps_json: string;
  active_calories: number | null;
  distance_m: number | null;
  resting_hr: number | null;
} & BandReadings;

type BandReadings = {
  spo2_latest: number | null;
  spo2_utc_ms: number | null;
  stress_latest: number | null;
  band_battery_pct: number | null;
  band_updated_utc_ms: number | null;
};

const ONLINE_THRESHOLD_MS = 5 * 60_000;
const BAND_ONLINE_THRESHOLD_MS = 90 * 60_000;
const RECENT_AWAKE_ACTIVITY_MS = 15 * 60_000;

export function redactActivityRow(
  row: RawActivityRow,
  deviceName: string,
  platform: string,
  mode: ViewMode,
  tz: string
): ActivityItemView {
  const isPrivateMode = mode === "private";
  const isBlacklisted = row.is_blacklisted === 1;
  const appName = isBlacklisted ? "私密活动" : row.app_name;
  const title = isPrivateMode && !isBlacklisted ? row.title : "";

  return {
    id: `${row.device_id}:${row.start_utc_ms}`,
    device_id: row.device_id,
    device_name: deviceName,
    platform,
    start_utc_ms: row.start_utc_ms,
    end_utc_ms: row.end_utc_ms,
    duration_ms: Math.max(0, row.end_utc_ms - row.start_utc_ms),
    hour: formatLocalHour(new Date(row.start_utc_ms), tz),
    app_name: appName,
    title,
    category: row.category,
    is_idle: row.is_idle === 1,
    is_blacklisted: isBlacklisted,
  };
}

export function inferAwakeStatus(
  devices: DeviceStatusView[],
  sleep: SleepSummaryView | null,
  dateIso: string,
  tz: string,
  nowMs: number
): "awake" | "asleep" | "unknown" {
  const todayIso = formatLocalDate(new Date(nowMs), tz);
  if (dateIso !== todayIso) {
    return sleep ? "awake" : "unknown";
  }
  const hasRecentActiveDevice = devices.some(
    (d) => !d.is_idle && nowMs - d.last_seen_utc_ms <= RECENT_AWAKE_ACTIVITY_MS
  );
  if (hasRecentActiveDevice) {
    return "awake";
  }
  if (sleep && nowMs >= sleep.start_utc_ms && nowMs <= sleep.end_utc_ms) {
    return "asleep";
  }
  if (sleep && sleep.end_utc_ms > 0 && nowMs > sleep.end_utc_ms) {
    return "awake";
  }
  return devices.some((d) => d.online) ? "awake" : "unknown";
}

function parseHourlySteps(rawJson: string | undefined): Record<string, number> {
  if (!rawJson) return {};
  try {
    const parsed = JSON.parse(rawJson);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, number>;
    }
  } catch {
    // ignore malformed json
  }
  return {};
}

function loadHealthSummary(
  db: DatabaseSync,
  dateIso: string,
  devices: DeviceStatusView[],
  tz: string,
  nowMs: number
): HealthSummaryView {
  const daily = db.prepare(
    `SELECT steps, hourly_steps_json, active_calories, distance_m, resting_hr,
            spo2_latest, spo2_utc_ms, stress_latest, band_battery_pct, band_updated_utc_ms
     FROM health_daily WHERE date_iso = ?`
  ).get(dateIso) as RawHealthDailyRow | undefined;

  const isToday = dateIso === formatLocalDate(new Date(nowMs), tz);
  const hrRows = db.prepare(
    `SELECT bucket_utc_ms, latest_ts_utc_ms, latest_bpm, avg_bpm, min_bpm, max_bpm
     FROM health_hr_buckets WHERE date_iso = ? ORDER BY bucket_utc_ms ASC`
  ).iterate(dateIso);
  const hrBuckets: HeartRateBucketPoint[] = [];
  let hrMin: number | null = null;
  let hrMax: number | null = null;
  let hrSum = 0;
  type LatestHr = { latest_bpm: number; latest_ts_utc_ms: number };
  let lastHr: LatestHr | undefined;
  for (const row of hrRows) {
    const r = row as HeartRateBucketPoint & LatestHr;
    lastHr = r;
    hrMin = hrMin === null ? r.min_bpm : Math.min(hrMin, r.min_bpm);
    hrMax = hrMax === null ? r.max_bpm : Math.max(hrMax, r.max_bpm);
    hrSum += r.avg_bpm;
    hrBuckets.push({
      bucket_utc_ms: r.bucket_utc_ms,
      latest_bpm: r.latest_bpm,
      avg_bpm: Math.round(r.avg_bpm * 10) / 10,
      min_bpm: r.min_bpm,
      max_bpm: r.max_bpm,
    });
  }
  const hrAvg = hrBuckets.length ? Math.round(hrSum / hrBuckets.length) : null;
  if (isToday && !lastHr) {
    lastHr = db.prepare(
      `SELECT latest_ts_utc_ms, latest_bpm
       FROM health_hr_buckets WHERE date_iso <= ? ORDER BY bucket_utc_ms DESC LIMIT 1`
    ).get(dateIso) as LatestHr | undefined;
  }

  const sleepRows = db.prepare(
    `SELECT start_utc_ms, end_utc_ms, duration_min, deep_min, light_min, rem_min, awake_min, score
     FROM sleep_sessions WHERE wake_date_iso = ? ORDER BY end_utc_ms ASC`
  ).iterate(dateIso);
  let sleep: SleepSummaryView | null = null;
  for (const row of sleepRows) {
    const session = row as SleepSummaryView;
    if (!sleep) {
      sleep = session;
      continue;
    }
    sleep.duration_min += session.duration_min;
    sleep.deep_min += session.deep_min;
    sleep.light_min += session.light_min;
    sleep.rem_min += session.rem_min;
    sleep.awake_min += session.awake_min;
    sleep.end_utc_ms = session.end_utc_ms;
    sleep.score = session.score;
  }
  if (isToday && !sleep) {
    const prevSleep = db.prepare(
      `SELECT start_utc_ms, end_utc_ms, duration_min, deep_min, light_min, rem_min, awake_min, score
       FROM sleep_sessions WHERE wake_date_iso <= ? ORDER BY end_utc_ms DESC LIMIT 1`
    ).get(dateIso) as SleepSummaryView | undefined;
    sleep = prevSleep ?? null;
  }

  let spo2Latest = daily?.spo2_latest ?? null;
  let spo2UtcMs = daily?.spo2_utc_ms ?? null;
  let stressLatest = daily?.stress_latest ?? null;
  let bandBatteryPct = daily?.band_battery_pct ?? null;
  let bandUpdatedUtcMs = daily?.band_updated_utc_ms ?? null;
  if (isToday && (spo2Latest === null || stressLatest === null || bandUpdatedUtcMs === null)) {
    const prevDaily = db.prepare(
      `SELECT spo2_latest, spo2_utc_ms, stress_latest, band_battery_pct, band_updated_utc_ms
       FROM health_daily
       WHERE date_iso < ? AND (spo2_latest IS NOT NULL OR stress_latest IS NOT NULL OR band_updated_utc_ms IS NOT NULL)
       ORDER BY date_iso DESC LIMIT 1`
    ).get(dateIso) as BandReadings | undefined;
    if (prevDaily) {
      if (spo2Latest === null) {
        spo2Latest = prevDaily.spo2_latest;
        spo2UtcMs = prevDaily.spo2_utc_ms;
      }
      if (stressLatest === null) {
        stressLatest = prevDaily.stress_latest;
      }
      if (bandBatteryPct === null) {
        bandBatteryPct = prevDaily.band_battery_pct;
      }
      if (bandUpdatedUtcMs === null) {
        bandUpdatedUtcMs = prevDaily.band_updated_utc_ms;
      }
    }
  }

  return {
    date: dateIso,
    steps: daily?.steps ?? 0,
    hourly_steps: parseHourlySteps(daily?.hourly_steps_json),
    hr_latest: lastHr ? lastHr.latest_bpm : null,
    hr_latest_utc_ms: lastHr ? lastHr.latest_ts_utc_ms : null,
    hr_min: hrMin,
    hr_max: hrMax,
    hr_avg: hrAvg,
    hr_resting: daily?.resting_hr ?? null,
    hr_buckets: hrBuckets,
    spo2_latest: spo2Latest,
    spo2_utc_ms: spo2UtcMs,
    stress_latest: stressLatest,
    distance_m: daily?.distance_m ?? null,
    active_calories: daily?.active_calories ?? null,
    band_battery_pct: bandBatteryPct,
    band_updated_utc_ms: bandUpdatedUtcMs,
    awake_status: inferAwakeStatus(devices, sleep, dateIso, tz, nowMs),
    sleep,
  };
}

interface DailySnapshot {
  common: {
    mode: ViewMode;
    date: string;
    tz: string;
    generated_utc_ms: number;
    devices: DeviceStatusView[];
    health: HealthSummaryView;
    app_breakdown: AppBreakdownView[];
  };
  hours: readonly number[];
  segments: ActivityItemView[];
  activity_stats: ActivityStats;
}

function loadDailySnapshot(
  db: DatabaseSync,
  dateIso: string,
  mode: ViewMode,
  tz: string,
  nowMs: number,
  filterDeviceId: string | null = null
): DailySnapshot {
  const devRows = db.prepare(
    `SELECT device_id, name, platform, last_seen_utc_ms, battery_pct, is_charging, current_app,
            ${mode === "private" ? "current_title" : "''"} AS current_title, is_idle, status
     FROM devices ORDER BY last_seen_utc_ms DESC`
  ).all() as RawDeviceRow[];
  const deviceMeta = new Map<string, RawDeviceRow>();
  for (const device of devRows) deviceMeta.set(device.device_id, device);

  const hours = dayHours(dateIso, tz);
  const actQuery = db.prepare(
    `SELECT device_id, start_utc_ms, end_utc_ms, app_name, ${mode === "private" ? "title" : "''"} AS title,
            category, is_idle, is_blacklisted
     FROM activity_segments WHERE end_utc_ms > ? AND start_utc_ms < ?${filterDeviceId ? " AND device_id = ?" : ""}`
  );
  const actRows = filterDeviceId
    ? actQuery.iterate(hours[0], hours[24], filterDeviceId)
    : actQuery.iterate(hours[0], hours[24]);
  const activities: ActivityItemView[] = [];
  for (const raw of actRows) {
    const row = raw as RawActivityRow;
    const meta = deviceMeta.get(row.device_id);
    activities.push(redactActivityRow(row, meta?.name ?? row.device_id, meta?.platform ?? "unknown", mode, tz));
  }
  const summary = summarizeDay(activities, hours);
  const devices: DeviceStatusView[] = devRows.map((d) => ({
    device_id: d.device_id,
    name: d.name,
    platform: d.platform,
    online: nowMs - d.last_seen_utc_ms <= (d.platform === "band" ? BAND_ONLINE_THRESHOLD_MS : ONLINE_THRESHOLD_MS),
    last_seen_utc_ms: d.last_seen_utc_ms,
    battery_pct: d.battery_pct,
    is_charging: d.is_charging === 1,
    current_app: d.current_app,
    current_title: d.current_title,
    is_idle: d.is_idle === 1,
    status: d.status,
    today_duration_ms: summary.byDevice.get(d.device_id) ?? 0,
  }));

  const health = loadHealthSummary(db, dateIso, devices, tz, nowMs);
  return {
    common: { mode, date: dateIso, tz, generated_utc_ms: nowMs, devices, health, app_breakdown: summary.app_breakdown },
    hours,
    segments: summary.segments,
    activity_stats: summary.activity_stats,
  };
}

function loadStats(db: DatabaseSync, { common, activity_stats }: DailySnapshot) {
  const { date: dateIso, tz, devices } = common;
  // The date range covers all devices. Half-open segments end at end_ms - 1.
  const span = db.prepare(
    `SELECT (SELECT MIN(start_utc_ms) FROM activity_segments) AS first_ms,
            (SELECT MAX(end_utc_ms) FROM activity_segments) AS end_ms,
            (SELECT MIN(date_iso) FROM health_daily) AS first_health,
            (SELECT MAX(date_iso) FROM health_daily) AS last_health`
  ).get() as { first_ms: number | null; end_ms: number | null; first_health: string | null; last_health: string | null };
  const dates = [span.first_health, span.last_health];
  if (span.first_ms !== null) dates.push(formatLocalDate(new Date(span.first_ms), tz));
  if (span.end_ms !== null) dates.push(formatLocalDate(new Date(span.end_ms - 1), tz));
  const range = dates.filter((value): value is string => !!value).sort();
  const firstDate = range[0] ?? dateIso;
  const lastDate = range.at(-1) ?? dateIso;
  const startDay = parseDateDay(firstDate), endDay = parseDateDay(lastDate);
  const spanDays = range.length && startDay !== null && endDay !== null ? endDay - startDay + 1 : 0;

  return {
    online_devices: devices.reduce((count, d) => count + Number(d.online), 0),
    total_devices: devices.length,
    day_total_ms: activity_stats.device_total_ms,
    active_ms: activity_stats.active_ms,
    duplicate_ms: activity_stats.duplicate_ms,
    overlap_note: true,
    span_days: spanDays,
    first_date: firstDate,
    last_date: lastDate,
  };
}

export function queryOverview(
  db: DatabaseSync,
  dateIso: string,
  mode: ViewMode,
  tz: string = DEFAULT_TIMEZONE,
  nowMs: number = Date.now()
) {
  const snapshot = loadDailySnapshot(db, dateIso, mode, tz, nowMs);
  return {
    ...snapshot.common,
    stats: loadStats(db, snapshot),
    recent_activities: snapshot.segments.slice(-20).reverse(),
  };
}

function loadDayDetails(db: DatabaseSync, snapshot: DailySnapshot, deviceId: string | null) {
  const { date: dateIso, devices, mode } = snapshot.common;
  const filter = deviceId ? "date_iso = ? AND device_id = ?" : "date_iso = ?";
  const params = deviceId ? [dateIso, deviceId] : [dateIso];
  const points = db.prepare(
    `SELECT id, device_id, utc_ms, kind, label, ${mode === "private" ? "detail" : "''"} AS detail
     FROM point_events WHERE ${filter} ORDER BY utc_ms ASC`
  );

  const lanes = new Map<string, SwimlaneRowView>();
  for (const { device_id, name, platform } of devices) {
    if (deviceId && device_id !== deviceId) continue;
    lanes.set(device_id, { device_id, name, platform, segments: [], point_events: [] });
  }
  for (const segment of snapshot.segments) {
    lanes.get(segment.device_id)?.segments.push(segment);
  }
  for (const row of points.iterate(...params)) {
    const pt = row as PointEventView;
    lanes.get(pt.device_id)?.point_events.push(pt);
  }

  let locations: LocationLogView[] = [];
  if (mode === "private") {
    locations = db.prepare(
      `SELECT id, device_id, utc_ms, lat, lng, accuracy_m, place_name, redacted_area
       FROM location_logs WHERE ${filter} ORDER BY utc_ms DESC`
    ).all(...params) as LocationLogView[];
  }

  return {
    selected_device_id: deviceId,
    swimlanes: [...lanes.values()],
    activity_stats: snapshot.activity_stats,
    locations,
    location_redacted: mode === "public",
  };
}

export function queryDay(
  db: DatabaseSync,
  dateIso: string,
  deviceId: string | null,
  mode: ViewMode,
  tz: string = DEFAULT_TIMEZONE,
  nowMs: number = Date.now()
) {
  const snapshot = loadDailySnapshot(db, dateIso, mode, tz, nowMs, deviceId);
  return {
    ...snapshot.common,
    ...loadDayDetails(db, snapshot, deviceId),
    hourly_activities: hourlyActivities(snapshot.segments, snapshot.hours),
  };
}

export function queryJournal(
  db: DatabaseSync,
  dateIso: string,
  deviceId: string | null,
  mode: ViewMode,
  tz: string = DEFAULT_TIMEZONE,
  nowMs: number = Date.now()
) {
  const snapshot = loadDailySnapshot(db, dateIso, mode, tz, nowMs, deviceId);
  return {
    ...snapshot.common,
    ...loadDayDetails(db, snapshot, deviceId),
    stats: loadStats(db, snapshot),
  };
}

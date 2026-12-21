import { DEFAULT_TIMEZONE, formatLocalDate, formatLocalHour, parseDateDay } from "./tz";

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

export interface HeartRateBucketPoint {
  bucket_utc_ms: number;
  latest_bpm: number;
  avg_bpm: number;
  min_bpm: number;
  max_bpm: number;
}

export interface SleepSummaryView {
  duration_min: number;
  deep_min: number;
  light_min: number;
  rem_min: number;
  awake_min: number;
  start_utc_ms: number;
  end_utc_ms: number;
  score: number;
}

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
  plan_name: string;
  is_idle: boolean;
  is_blacklisted: boolean;
}

export interface PointEventView {
  id: string;
  device_id: string;
  utc_ms: number;
  kind: string;
  label: string;
  detail: string;
}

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

export interface LocationLogView {
  id: string;
  device_id: string;
  utc_ms: number;
  lat: number | null;
  lng: number | null;
  accuracy_m: number | null;
  place_name: string;
  redacted_area: string;
}

interface RawDeviceRow {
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
}

interface RawActivityRow {
  device_id: string;
  start_utc_ms: number;
  end_utc_ms: number;
  app_name: string;
  title: string;
  category: string;
  plan_id: string;
  plan_name: string;
  is_idle: number;
  is_blacklisted: number;
}

interface RawPointEventRow {
  id: string;
  device_id: string;
  utc_ms: number;
  kind: string;
  label: string;
  detail: string;
}

interface RawHealthDailyRow {
  date_iso: string;
  steps: number;
  hourly_steps_json: string;
  active_calories: number | null;
  distance_m: number | null;
  resting_hr: number | null;
  spo2_latest: number | null;
  spo2_utc_ms: number | null;
  stress_latest: number | null;
  band_battery_pct: number | null;
  band_updated_utc_ms: number | null;
}

interface RawSleepRow {
  start_utc_ms: number;
  end_utc_ms: number;
  duration_min: number;
  deep_min: number;
  light_min: number;
  rem_min: number;
  awake_min: number;
  score: number;
}

interface RawLocationRow {
  id: string;
  device_id: string;
  utc_ms: number;
  lat: number | null;
  lng: number | null;
  accuracy_m: number | null;
  place_name: string;
  redacted_area: string;
}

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
  const appName = isBlacklisted && !isPrivateMode ? "私密活动" : row.app_name;
  const title = isPrivateMode && !isBlacklisted ? row.title : "";
  const planName = isBlacklisted && !isPrivateMode ? "私密活动" : row.plan_name;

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
    plan_name: planName,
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

async function loadHealthSummary(
  db: D1Database,
  dateIso: string,
  devices: DeviceStatusView[],
  tz: string,
  nowMs: number
): Promise<HealthSummaryView> {
  const daily = await db
    .prepare(
      `SELECT date_iso, steps, hourly_steps_json, active_calories, distance_m, resting_hr,
              spo2_latest, spo2_utc_ms, stress_latest, band_battery_pct, band_updated_utc_ms
       FROM health_daily WHERE date_iso = ?1`
    )
    .bind(dateIso)
    .first<RawHealthDailyRow>();

  const hrRows = await db
    .prepare(
      `SELECT bucket_utc_ms, latest_ts_utc_ms, latest_bpm, avg_bpm, min_bpm, max_bpm
       FROM health_hr_buckets WHERE date_iso = ?1 ORDER BY bucket_utc_ms ASC`
    )
    .bind(dateIso)
    .all<{
      bucket_utc_ms: number;
      latest_ts_utc_ms: number;
      latest_bpm: number;
      avg_bpm: number;
      min_bpm: number;
      max_bpm: number;
    }>();

  const sleepRows = await db
    .prepare(
      `SELECT start_utc_ms, end_utc_ms, duration_min, deep_min, light_min, rem_min, awake_min, score
       FROM sleep_sessions WHERE wake_date_iso = ?1 ORDER BY end_utc_ms ASC`
    )
    .bind(dateIso)
    .all<RawSleepRow>();

  const hrBuckets: HeartRateBucketPoint[] = (hrRows.results ?? []).map((r) => ({
    bucket_utc_ms: r.bucket_utc_ms,
    latest_bpm: r.latest_bpm,
    avg_bpm: Math.round(r.avg_bpm * 10) / 10,
    min_bpm: r.min_bpm,
    max_bpm: r.max_bpm,
  }));

  const isToday = dateIso === formatLocalDate(new Date(nowMs), tz);
  const rawHrResults = hrRows.results ?? [];
  let lastHr = rawHrResults.length > 0 ? rawHrResults[rawHrResults.length - 1] : null;
  if (isToday && !lastHr) {
    lastHr = await db
      .prepare(
        `SELECT bucket_utc_ms, latest_ts_utc_ms, latest_bpm, avg_bpm, min_bpm, max_bpm
         FROM health_hr_buckets WHERE date_iso <= ?1 ORDER BY bucket_utc_ms DESC LIMIT 1`
      )
      .bind(dateIso)
      .first<{
        bucket_utc_ms: number;
        latest_ts_utc_ms: number;
        latest_bpm: number;
        avg_bpm: number;
        min_bpm: number;
        max_bpm: number;
      }>();
  }
  const hrMin = rawHrResults.length > 0 ? Math.min(...rawHrResults.map((r) => r.min_bpm)) : null;
  const hrMax = rawHrResults.length > 0 ? Math.max(...rawHrResults.map((r) => r.max_bpm)) : null;
  const hrAvg =
    rawHrResults.length > 0
      ? Math.round(rawHrResults.reduce((sum, r) => sum + r.avg_bpm, 0) / rawHrResults.length)
      : null;

  const sleepList = sleepRows.results ?? [];
  let sleep: SleepSummaryView | null =
    sleepList.length > 0
      ? {
          duration_min: sleepList.reduce((s, r) => s + r.duration_min, 0),
          deep_min: sleepList.reduce((s, r) => s + r.deep_min, 0),
          light_min: sleepList.reduce((s, r) => s + r.light_min, 0),
          rem_min: sleepList.reduce((s, r) => s + r.rem_min, 0),
          awake_min: sleepList.reduce((s, r) => s + r.awake_min, 0),
          start_utc_ms: sleepList[0].start_utc_ms,
          end_utc_ms: sleepList[sleepList.length - 1].end_utc_ms,
          score: sleepList[sleepList.length - 1].score,
        }
      : null;
  if (isToday && !sleep) {
    const prevSleep = await db
      .prepare(
        `SELECT start_utc_ms, end_utc_ms, duration_min, deep_min, light_min, rem_min, awake_min, score
         FROM sleep_sessions WHERE wake_date_iso <= ?1 ORDER BY end_utc_ms DESC LIMIT 1`
      )
      .bind(dateIso)
      .first<RawSleepRow>();
    if (prevSleep) {
      sleep = prevSleep;
    }
  }

  let spo2Latest = daily?.spo2_latest ?? null;
  let spo2UtcMs = daily?.spo2_utc_ms ?? null;
  let stressLatest = daily?.stress_latest ?? null;
  let bandBatteryPct = daily?.band_battery_pct ?? null;
  let bandUpdatedUtcMs = daily?.band_updated_utc_ms ?? null;
  if (isToday && (spo2Latest === null || stressLatest === null || bandUpdatedUtcMs === null)) {
    const prevDaily = await db
      .prepare(
        `SELECT spo2_latest, spo2_utc_ms, stress_latest, band_battery_pct, band_updated_utc_ms
         FROM health_daily
         WHERE date_iso < ?1 AND (spo2_latest IS NOT NULL OR stress_latest IS NOT NULL OR band_updated_utc_ms IS NOT NULL)
         ORDER BY date_iso DESC LIMIT 1`
      )
      .bind(dateIso)
      .first<{
        spo2_latest: number | null;
        spo2_utc_ms: number | null;
        stress_latest: number | null;
        band_battery_pct: number | null;
        band_updated_utc_ms: number | null;
      }>();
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

function computeAppBreakdown(items: ActivityItemView[]): AppBreakdownView[] {
  const byApp = new Map<string, number>();
  let totalActiveMs = 0;
  for (const item of items) {
    if (item.is_idle) continue;
    byApp.set(item.app_name, (byApp.get(item.app_name) ?? 0) + item.duration_ms);
    totalActiveMs += item.duration_ms;
  }
  return [...byApp.entries()]
    .map(([app_name, duration_ms]) => ({
      app_name,
      duration_ms,
      pct: totalActiveMs > 0 ? Math.round((duration_ms / totalActiveMs) * 100) : 0,
    }))
    .sort((a, b) => b.duration_ms - a.duration_ms)
    .slice(0, 12);
}

async function loadDevicesAndDayItems(
  db: D1Database,
  dateIso: string,
  mode: ViewMode,
  tz: string,
  nowMs: number,
  filterDeviceId: string | null = null
) {
  const devRows = await db
    .prepare(
      `SELECT device_id, name, platform, last_seen_utc_ms, battery_pct, is_charging, current_app, current_title, is_idle, status
       FROM devices ORDER BY last_seen_utc_ms DESC`
    )
    .all<RawDeviceRow>();

  const actQuery = filterDeviceId
    ? db
        .prepare(
          `SELECT device_id, start_utc_ms, end_utc_ms, app_name, title, category, plan_id, plan_name, is_idle, is_blacklisted
           FROM activity_segments WHERE date_iso = ?1 AND device_id = ?2 ORDER BY start_utc_ms ASC`
        )
        .bind(dateIso, filterDeviceId)
    : db
        .prepare(
          `SELECT device_id, start_utc_ms, end_utc_ms, app_name, title, category, plan_id, plan_name, is_idle, is_blacklisted
           FROM activity_segments WHERE date_iso = ?1 ORDER BY start_utc_ms ASC`
        )
        .bind(dateIso);

  const actRows = await actQuery.all<RawActivityRow>();

  const deviceMeta = new Map<string, { name: string; platform: string }>();
  for (const d of devRows.results ?? []) {
    deviceMeta.set(d.device_id, { name: d.name, platform: d.platform });
  }

  const todayMsByDevice = new Map<string, number>();
  const activities: ActivityItemView[] = (actRows.results ?? []).map((row) => {
    const meta = deviceMeta.get(row.device_id) ?? { name: row.device_id, platform: "unknown" };
    const view = redactActivityRow(row, meta.name, meta.platform, mode, tz);
    if (!view.is_idle) {
      todayMsByDevice.set(row.device_id, (todayMsByDevice.get(row.device_id) ?? 0) + view.duration_ms);
    }
    return view;
  });

  const devices: DeviceStatusView[] = (devRows.results ?? []).map((d) => ({
    device_id: d.device_id,
    name: d.name,
    platform: d.platform,
    online: nowMs - d.last_seen_utc_ms <= (d.platform === "band" ? BAND_ONLINE_THRESHOLD_MS : ONLINE_THRESHOLD_MS),
    last_seen_utc_ms: d.last_seen_utc_ms,
    battery_pct: d.battery_pct,
    is_charging: d.is_charging === 1,
    current_app: d.current_app,
    current_title: mode === "private" ? d.current_title : "",
    is_idle: d.is_idle === 1,
    status: d.status,
    today_duration_ms: todayMsByDevice.get(d.device_id) ?? 0,
  }));

  return { devices, activities };
}

export async function queryOverview(
  db: D1Database,
  dateIso: string,
  mode: ViewMode,
  tz: string = DEFAULT_TIMEZONE,
  nowMs: number = Date.now()
) {
  const { devices, activities } = await loadDevicesAndDayItems(db, dateIso, mode, tz, nowMs);
  const health = await loadHealthSummary(db, dateIso, devices, tz, nowMs);

  // Separate MIN and MAX lookups let SQLite seek to the edges of the date indexes.
  const spanRow = await db
    .prepare(
      `SELECT MIN(first_date) AS first_date, MAX(last_date) AS last_date FROM (
         SELECT (SELECT MIN(date_iso) FROM activity_segments) AS first_date,
                (SELECT MAX(date_iso) FROM activity_segments) AS last_date
         UNION ALL
         SELECT (SELECT MIN(date_iso) FROM health_daily),
                (SELECT MAX(date_iso) FROM health_daily)
       )`
    )
    .first<{ first_date: string | null; last_date: string | null }>();

  let spanDays = 0;
  if (spanRow?.first_date && spanRow?.last_date) {
    const startDay = parseDateDay(spanRow.first_date);
    const endDay = parseDateDay(spanRow.last_date);
    if (startDay !== null && endDay !== null) {
      spanDays = Math.max(1, endDay - startDay + 1);
    }
  }

  const dayTotalMs = activities
    .filter((a) => !a.is_idle)
    .reduce((sum, a) => sum + a.duration_ms, 0);

  return {
    mode,
    date: dateIso,
    tz,
    generated_utc_ms: nowMs,
    stats: {
      online_devices: devices.filter((d) => d.online).length,
      total_devices: devices.length,
      day_total_ms: dayTotalMs,
      overlap_note: true,
      span_days: spanDays,
      first_date: spanRow?.first_date ?? dateIso,
      last_date: spanRow?.last_date ?? dateIso,
    },
    devices,
    health,
    recent_activities: [...activities].reverse().slice(0, 20),
    app_breakdown: computeAppBreakdown(activities),
  };
}

export async function queryDay(
  db: D1Database,
  dateIso: string,
  deviceId: string | null,
  mode: ViewMode,
  tz: string = DEFAULT_TIMEZONE,
  nowMs: number = Date.now()
) {
  const { devices, activities } = await loadDevicesAndDayItems(
    db,
    dateIso,
    mode,
    tz,
    nowMs,
    deviceId
  );
  const health = await loadHealthSummary(db, dateIso, devices, tz, nowMs);

  const ptRows = deviceId
    ? await db
        .prepare(
          "SELECT id, device_id, utc_ms, kind, label, detail FROM point_events WHERE date_iso = ?1 AND device_id = ?2 ORDER BY utc_ms ASC"
        )
        .bind(dateIso, deviceId)
        .all<RawPointEventRow>()
    : await db
        .prepare(
          "SELECT id, device_id, utc_ms, kind, label, detail FROM point_events WHERE date_iso = ?1 ORDER BY utc_ms ASC"
        )
        .bind(dateIso)
        .all<RawPointEventRow>();

  const pointEventsByDevice = new Map<string, PointEventView[]>();
  for (const pt of ptRows.results ?? []) {
    const list = pointEventsByDevice.get(pt.device_id) ?? [];
    list.push({
      id: pt.id,
      device_id: pt.device_id,
      utc_ms: pt.utc_ms,
      kind: pt.kind,
      label: pt.label,
      detail: mode === "private" ? pt.detail : "",
    });
    pointEventsByDevice.set(pt.device_id, list);
  }

  const targetDevices = deviceId ? devices.filter((d) => d.device_id === deviceId) : devices;
  const swimlanes: SwimlaneRowView[] = targetDevices.map((d) => ({
    device_id: d.device_id,
    name: d.name,
    platform: d.platform,
    segments: activities.filter((a) => a.device_id === d.device_id),
    point_events: pointEventsByDevice.get(d.device_id) ?? [],
  }));

  const hourlyMap = new Map<number, ActivityItemView[]>();
  for (const item of activities) {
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

  let locations: LocationLogView[] = [];
  if (mode === "private") {
    const locRows = deviceId
      ? await db
          .prepare(
            "SELECT id, device_id, utc_ms, lat, lng, accuracy_m, place_name, redacted_area FROM location_logs WHERE date_iso = ?1 AND device_id = ?2 ORDER BY utc_ms DESC"
          )
          .bind(dateIso, deviceId)
          .all<RawLocationRow>()
      : await db
          .prepare(
            "SELECT id, device_id, utc_ms, lat, lng, accuracy_m, place_name, redacted_area FROM location_logs WHERE date_iso = ?1 ORDER BY utc_ms DESC"
          )
          .bind(dateIso)
          .all<RawLocationRow>();
    locations = locRows.results ?? [];
  }

  return {
    mode,
    date: dateIso,
    tz,
    generated_utc_ms: nowMs,
    selected_device_id: deviceId,
    devices,
    swimlanes,
    hourly_activities,
    app_breakdown: computeAppBreakdown(activities),
    locations,
    location_redacted: mode === "public",
    health,
  };
}

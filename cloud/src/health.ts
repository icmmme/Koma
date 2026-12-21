import { DEFAULT_TIMEZONE, formatLocalDate, formatLocalHour, isValidDateIso, resolveDateIso } from "./tz";

export interface NormalizedSleepStage {
  stage: string;
  start: string;
  end: string;
  duration_seconds: number;
}

export interface NormalizedSleepSession {
  wake_date_iso: string;
  start_utc_ms: number;
  end_utc_ms: number;
  duration_min: number;
  deep_min: number;
  light_min: number;
  rem_min: number;
  awake_min: number;
  score: number;
  source: string;
  stages: NormalizedSleepStage[];
}

export interface HeartRateBucketRecord {
  date_iso: string;
  bucket_utc_ms: number;
  latest_ts_utc_ms: number;
  latest_bpm: number;
  avg_bpm: number;
  min_bpm: number;
  max_bpm: number;
  sample_count: number;
}

export function bucket5MinUtcMs(tsUtcMs: number): number {
  return Math.floor(tsUtcMs / 300_000) * 300_000;
}

export function sleepStageMetricKey(
  stage: unknown
): "awake_min" | "light_min" | "deep_min" | "rem_min" | null {
  const name = String(stage ?? "").trim().toLowerCase();
  if (name === "1" || name === "3" || name === "7" || name.includes("awake") || name.includes("out_of_bed")) {
    return "awake_min";
  }
  if (name === "4" || name.includes("light")) return "light_min";
  if (name === "5" || name.includes("deep")) return "deep_min";
  if (name === "6" || name.includes("rem")) return "rem_min";
  return null;
}

function parseTimestampMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === "string" && value.trim()) {
    const asNum = Number(value);
    if (Number.isFinite(asNum) && /^\d+(\.\d+)?$/.test(value.trim())) {
      return asNum < 1e12 ? Math.round(asNum * 1000) : Math.round(asNum);
    }
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function nullableFinite(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

export function normalizeSleepSession(
  rawSession: unknown,
  tz: string = DEFAULT_TIMEZONE,
  fallbackWakeDate?: string
): NormalizedSleepSession | null {
  if (!rawSession || typeof rawSession !== "object" || Array.isArray(rawSession)) {
    return null;
  }
  const raw = rawSession as Record<string, unknown>;
  const endMs = parseTimestampMs(raw.session_end_time ?? raw.end ?? raw.endTime);
  const explicitStartMs = parseTimestampMs(raw.session_start_time ?? raw.start ?? raw.startTime);

  const stagesRaw = Array.isArray(raw.stages) ? raw.stages : [];
  const stages: NormalizedSleepStage[] = [];
  for (const item of stagesRaw) {
    if (!item || typeof item !== "object") continue;
    const s = item as Record<string, unknown>;
    const stMs = parseTimestampMs(s.start_time ?? s.start);
    const enMs = parseTimestampMs(s.end_time ?? s.end);
    if (stMs === null || enMs === null || enMs <= stMs) continue;
    const sec = Math.max(0, Number(s.duration_seconds ?? 0)) || Math.round((enMs - stMs) / 1000);
    stages.push({
      stage: String(s.stage ?? "unknown"),
      start: new Date(stMs).toISOString(),
      end: new Date(enMs).toISOString(),
      duration_seconds: sec,
    });
  }
  stages.sort((a, b) => a.start.localeCompare(b.start));

  let durationSeconds = Math.max(0, Number(raw.duration_seconds ?? 0));
  if (durationSeconds <= 0 && Number.isFinite(Number(raw.duration_min ?? raw.duration))) {
    durationSeconds = Math.max(0, Number(raw.duration_min ?? raw.duration)) * 60;
  }
  if (durationSeconds <= 0 && explicitStartMs !== null && endMs !== null && endMs > explicitStartMs) {
    durationSeconds = Math.round((endMs - explicitStartMs) / 1000);
  }
  if (endMs === null || durationSeconds <= 0) {
    return null;
  }

  const stageStartMs = stages.length > 0 ? Date.parse(stages[0].start) : null;
  const startMs =
    explicitStartMs ??
    (stageStartMs !== null && Number.isFinite(stageStartMs)
      ? stageStartMs
      : endMs - Math.round(durationSeconds * 1000));

  let deepMin = 0;
  let lightMin = 0;
  let remMin = 0;
  let awakeMin = 0;
  if (stages.length > 0) {
    for (const st of stages) {
      const mins = Math.round(st.duration_seconds / 60);
      const metric = sleepStageMetricKey(st.stage);
      if (metric === "deep_min") deepMin += mins;
      else if (metric === "light_min") lightMin += mins;
      else if (metric === "rem_min") remMin += mins;
      else if (metric === "awake_min") awakeMin += mins;
    }
  } else {
    deepMin = Math.max(0, Math.round(Number(raw.deep_min ?? raw.deep ?? 0)));
    lightMin = Math.max(0, Math.round(Number(raw.light_min ?? raw.light ?? 0)));
    remMin = Math.max(0, Math.round(Number(raw.rem_min ?? raw.rem ?? 0)));
    awakeMin = Math.max(0, Math.round(Number(raw.awake_min ?? raw.awake ?? 0)));
  }

  const wakeDateIso =
    fallbackWakeDate && isValidDateIso(fallbackWakeDate)
      ? fallbackWakeDate
      : formatLocalDate(new Date(endMs), tz);

  return {
    wake_date_iso: wakeDateIso,
    start_utc_ms: startMs,
    end_utc_ms: endMs,
    duration_min: Math.round(durationSeconds / 60),
    deep_min: deepMin,
    light_min: lightMin,
    rem_min: remMin,
    awake_min: awakeMin,
    score: Math.max(0, Math.round(Number(raw.score ?? 0))),
    source: typeof raw.source === "string" && raw.source.trim() ? raw.source.trim() : "band-health-sync",
    stages,
  };
}

export function sleepSessionsOverlap(a: NormalizedSleepSession, b: NormalizedSleepSession): boolean {
  return a.start_utc_ms < b.end_utc_ms && b.start_utc_ms < a.end_utc_ms;
}

export function moreCompleteSleepSession(
  a: NormalizedSleepSession,
  b: NormalizedSleepSession
): NormalizedSleepSession {
  if (a.end_utc_ms !== b.end_utc_ms) {
    return a.end_utc_ms > b.end_utc_ms ? a : b;
  }
  return b.duration_min > a.duration_min ? b : a;
}

export function mergeSleepSessionList(
  existing: NormalizedSleepSession[],
  incoming: NormalizedSleepSession[]
): NormalizedSleepSession[] {
  const merged: NormalizedSleepSession[] = [];
  const upsert = (candidate: NormalizedSleepSession) => {
    const idx = merged.findIndex((item) => sleepSessionsOverlap(item, candidate));
    if (idx === -1) {
      merged.push(candidate);
    } else {
      merged[idx] = moreCompleteSleepSession(merged[idx], candidate);
    }
  };
  for (const item of existing) upsert(item);
  for (const item of incoming) upsert(item);
  return merged.sort((a, b) => a.end_utc_ms - b.end_utc_ms || a.start_utc_ms - b.start_utc_ms);
}

export function mergeHeartRateSampleIntoBucket(
  existing: HeartRateBucketRecord | null,
  dateIso: string,
  tsUtcMs: number,
  bpm: number
): HeartRateBucketRecord {
  const bucketUtcMs = bucket5MinUtcMs(tsUtcMs);
  if (!existing) {
    return {
      date_iso: dateIso,
      bucket_utc_ms: bucketUtcMs,
      latest_ts_utc_ms: tsUtcMs,
      latest_bpm: bpm,
      avg_bpm: bpm,
      min_bpm: bpm,
      max_bpm: bpm,
      sample_count: 1,
    };
  }
  // Exact same timestamp re-uploaded -> keep idempotent without skewing average
  if (existing.latest_ts_utc_ms === tsUtcMs) {
    return {
      ...existing,
      latest_bpm: bpm,
      min_bpm: Math.min(existing.min_bpm, bpm),
      max_bpm: Math.max(existing.max_bpm, bpm),
    };
  }
  const nextCount = existing.sample_count + 1;
  const nextAvg = Math.round(((existing.avg_bpm * existing.sample_count + bpm) / nextCount) * 10) / 10;
  const isNewer = tsUtcMs > existing.latest_ts_utc_ms;
  return {
    date_iso: dateIso,
    bucket_utc_ms: bucketUtcMs,
    latest_ts_utc_ms: isNewer ? tsUtcMs : existing.latest_ts_utc_ms,
    latest_bpm: isNewer ? bpm : existing.latest_bpm,
    avg_bpm: nextAvg,
    min_bpm: Math.min(existing.min_bpm, bpm),
    max_bpm: Math.max(existing.max_bpm, bpm),
    sample_count: nextCount,
  };
}

interface HealthDailyRow {
  date_iso: string;
  steps: number;
  hourly_steps_json: string;
  active_calories: number | null;
  total_calories: number | null;
  distance_m: number | null;
  resting_hr: number | null;
  spo2_latest: number | null;
  spo2_utc_ms: number | null;
  stress_latest: number | null;
  band_battery_pct: number | null;
  band_updated_utc_ms: number | null;
  workouts_json: string;
  updated_utc_ms: number;
}

function parseJsonRecord(raw: string): Record<string, number> {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, number>;
    }
  } catch {
    // ignore malformed json
  }
  return {};
}

function parseJsonArray(raw: string): Array<Record<string, unknown>> {
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed as Array<Record<string, unknown>>;
  } catch {
    // ignore malformed json
  }
  return [];
}

export async function ingestHealthPayload(
  db: D1Database,
  rawBody: unknown,
  tz: string = DEFAULT_TIMEZONE,
  nowMs: number = Date.now()
): Promise<{ date: string; updated_dates: string[] }> {
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new Error("Request body must be a JSON object");
  }
  const body = rawBody as Record<string, unknown>;
  const dateIso = resolveDateIso(typeof body.date === "string" ? body.date : null, tz);
  if (typeof body.date === "string" && !isValidDateIso(body.date)) {
    throw new Error("date must be YYYY-MM-DD");
  }

  const type = typeof body.type === "string" ? body.type : "";
  const data =
    body.data && typeof body.data === "object" && !Array.isArray(body.data)
      ? (body.data as Record<string, unknown>)
      : {};

  const touchedDates = new Set<string>([dateIso]);

  // 1. Sleep sessions (array or single-object compat)
  const sleepByWakeDate = new Map<string, NormalizedSleepSession[]>();
  if (Array.isArray(body.sleep)) {
    for (const rawSession of body.sleep) {
      const normalized = normalizeSleepSession(rawSession, tz);
      if (!normalized) continue;
      touchedDates.add(normalized.wake_date_iso);
      const list = sleepByWakeDate.get(normalized.wake_date_iso) ?? [];
      list.push(normalized);
      sleepByWakeDate.set(normalized.wake_date_iso, list);
    }
  } else if (type === "sleep" || (body.sleep && typeof body.sleep === "object")) {
    const rawObj = type === "sleep" ? data : (body.sleep as Record<string, unknown>);
    const normalized = normalizeSleepSession(rawObj, tz, dateIso);
    if (normalized) {
      touchedDates.add(normalized.wake_date_iso);
      sleepByWakeDate.set(normalized.wake_date_iso, [normalized]);
    }
  }

  for (const [wakeDateIso, incomingSessions] of sleepByWakeDate) {
    const existingRows = await db
      .prepare(
        `SELECT wake_date_iso, start_utc_ms, end_utc_ms, duration_min, deep_min, light_min, rem_min, awake_min, score, source, stages_json
         FROM sleep_sessions WHERE wake_date_iso = ?1`
      )
      .bind(wakeDateIso)
      .all<{
        wake_date_iso: string;
        start_utc_ms: number;
        end_utc_ms: number;
        duration_min: number;
        deep_min: number;
        light_min: number;
        rem_min: number;
        awake_min: number;
        score: number;
        source: string;
        stages_json: string;
      }>();

    const existingSessions: NormalizedSleepSession[] = (existingRows.results ?? []).map((r) => ({
      wake_date_iso: r.wake_date_iso,
      start_utc_ms: r.start_utc_ms,
      end_utc_ms: r.end_utc_ms,
      duration_min: r.duration_min,
      deep_min: r.deep_min,
      light_min: r.light_min,
      rem_min: r.rem_min,
      awake_min: r.awake_min,
      score: r.score,
      source: r.source,
      stages: parseJsonArray(r.stages_json) as unknown as NormalizedSleepStage[],
    }));

    const merged = mergeSleepSessionList(existingSessions, incomingSessions);
    const serializeSleep = (list: NormalizedSleepSession[]) =>
      JSON.stringify(
        list.map((s) => [
          s.start_utc_ms,
          s.end_utc_ms,
          s.duration_min,
          s.deep_min,
          s.light_min,
          s.rem_min,
          s.awake_min,
          s.score,
        ])
      );
    if (serializeSleep(existingSessions) === serializeSleep(merged)) {
      continue;
    }
    const statements: D1PreparedStatement[] = [
      db.prepare("DELETE FROM sleep_sessions WHERE wake_date_iso = ?1").bind(wakeDateIso),
    ];
    for (const sess of merged) {
      statements.push(
        db
          .prepare(
            `INSERT INTO sleep_sessions
              (wake_date_iso, start_utc_ms, end_utc_ms, duration_min, deep_min, light_min, rem_min, awake_min, score, source, stages_json, updated_utc_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)`
          )
          .bind(
            sess.wake_date_iso,
            sess.start_utc_ms,
            sess.end_utc_ms,
            sess.duration_min,
            sess.deep_min,
            sess.light_min,
            sess.rem_min,
            sess.awake_min,
            sess.score,
            sess.source,
            JSON.stringify(sess.stages),
            nowMs
          )
      );
    }
    await db.batch(statements);
  }

  // 2. Load or initialize health_daily row for body.date
  const existingDaily = await db
    .prepare("SELECT * FROM health_daily WHERE date_iso = ?1")
    .bind(dateIso)
    .first<HealthDailyRow>();

  let steps = existingDaily?.steps ?? 0;
  const hourlySteps = parseJsonRecord(existingDaily?.hourly_steps_json ?? "{}");
  let activeCalories = existingDaily?.active_calories ?? null;
  let totalCalories = existingDaily?.total_calories ?? null;
  let distanceM = existingDaily?.distance_m ?? null;
  let restingHr = existingDaily?.resting_hr ?? null;
  let spo2Latest = existingDaily?.spo2_latest ?? null;
  let spo2UtcMs = existingDaily?.spo2_utc_ms ?? null;
  let stressLatest = existingDaily?.stress_latest ?? null;
  let bandBatteryPct = existingDaily?.band_battery_pct ?? null;
  let bandUpdatedUtcMs = existingDaily?.band_updated_utc_ms ?? null;
  let workouts = parseJsonArray(existingDaily?.workouts_json ?? "[]");

  // Steps
  if (type === "steps" || body.steps !== undefined) {
    let newTotal = 0;
    if (Array.isArray(body.steps)) {
      const timedEntries: Array<{ tsMs: number; count: number }> = [];
      for (const item of body.steps) {
        if (!item || typeof item !== "object") continue;
        const entry = item as Record<string, unknown>;
        const count = Math.max(0, Math.round(Number(entry.count ?? entry.total ?? entry.value ?? 0)));
        newTotal = Math.max(newTotal, count);
        const tsMs = parseTimestampMs(entry.timestamp ?? entry.ts ?? entry.time);
        if (tsMs !== null) {
          timedEntries.push({ tsMs, count });
        } else if (typeof entry.hour === "number" && Number.isFinite(entry.hour)) {
          const hKey = String(Math.max(0, Math.min(23, Math.trunc(entry.hour)))).padStart(2, "0");
          const delta = Math.max(0, Math.round(Number(entry.delta ?? entry.steps ?? count)));
          hourlySteps[hKey] = Math.max(hourlySteps[hKey] ?? 0, delta);
        }
      }
      if (timedEntries.length > 0) {
        timedEntries.sort((a, b) => a.tsMs - b.tsMs);
        const derivedHourly: Record<string, number> = {};
        let prevCount = 0;
        for (const item of timedEntries) {
          const hKey = String(formatLocalHour(new Date(item.tsMs), tz)).padStart(2, "0");
          const delta = Math.max(0, item.count - prevCount);
          derivedHourly[hKey] = (derivedHourly[hKey] ?? 0) + delta;
          prevCount = Math.max(prevCount, item.count);
        }
        for (const [hKey, val] of Object.entries(derivedHourly)) {
          hourlySteps[hKey] = Math.max(hourlySteps[hKey] ?? 0, val);
        }
      }
    } else {
      const valueObj =
        type === "steps"
          ? data
          : body.steps && typeof body.steps === "object"
            ? (body.steps as Record<string, unknown>)
            : {};
      newTotal = Math.max(
        0,
        Math.round(Number(valueObj.total ?? valueObj.count ?? valueObj.value ?? 0))
      );
    }
    steps = Math.max(steps, newTotal);
  }

  // Heart rate -> 5-minute buckets
  if (type === "heart_rate" || body.heart_rate !== undefined) {
    const entries = Array.isArray(body.heart_rate)
      ? body.heart_rate
      : [type === "heart_rate" ? data : (body.heart_rate ?? {})];

    // The Huawei bridge sends complete changed windows. Do not add them to
    // the old average again on retries or when late readings arrive.
    const snapshot = body.hr_bucket_snapshot === true;
    const pendingBuckets = new Map<string, HeartRateBucketRecord>();
    const existingCache = new Map<string, HeartRateBucketRecord | null>();

    for (const rawEntry of entries) {
      if (!rawEntry || typeof rawEntry !== "object") continue;
      const entry = rawEntry as Record<string, unknown>;
      const restVal = nullableFinite(entry.resting ?? entry.resting_bpm);
      if (restVal !== null && restVal > 0 && restVal < 255) {
        restingHr = Math.round(restVal);
      }

      const bpm = Math.round(Number(entry.value ?? entry.bpm ?? 0));
      if (!Number.isFinite(bpm) || bpm <= 0 || bpm >= 255) continue;

      const tsMs = parseTimestampMs(entry.timestamp ?? entry.ts ?? entry.time) ?? nowMs;
      const sampleDateIso = formatLocalDate(new Date(tsMs), tz);
      touchedDates.add(sampleDateIso);
      const bucketMs = bucket5MinUtcMs(tsMs);
      const mapKey = `${sampleDateIso}:${bucketMs}`;

      let currentBucket = pendingBuckets.get(mapKey);
      if (!currentBucket && !snapshot) {
        if (!existingCache.has(mapKey)) {
          const row = await db
            .prepare(
              `SELECT date_iso, bucket_utc_ms, latest_ts_utc_ms, latest_bpm, avg_bpm, min_bpm, max_bpm, sample_count
               FROM health_hr_buckets WHERE date_iso = ?1 AND bucket_utc_ms = ?2`
            )
            .bind(sampleDateIso, bucketMs)
            .first<HeartRateBucketRecord>();
          existingCache.set(mapKey, row ?? null);
        }
        currentBucket = existingCache.get(mapKey) ?? undefined;
      }

      const updated = mergeHeartRateSampleIntoBucket(currentBucket ?? null, sampleDateIso, tsMs, bpm);
      pendingBuckets.set(mapKey, updated);
    }

    if (pendingBuckets.size > 0) {
      const hrStatements: D1PreparedStatement[] = [];
      for (const b of pendingBuckets.values()) {
        hrStatements.push(
          db
            .prepare(
              `INSERT INTO health_hr_buckets
                (date_iso, bucket_utc_ms, latest_ts_utc_ms, latest_bpm, avg_bpm, min_bpm, max_bpm, sample_count)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
               ON CONFLICT(date_iso, bucket_utc_ms) DO UPDATE SET
                 latest_ts_utc_ms = excluded.latest_ts_utc_ms,
                 latest_bpm = excluded.latest_bpm,
                 avg_bpm = excluded.avg_bpm,
                 min_bpm = excluded.min_bpm,
                 max_bpm = excluded.max_bpm,
                 sample_count = excluded.sample_count
               WHERE excluded.latest_ts_utc_ms > health_hr_buckets.latest_ts_utc_ms
                  OR (excluded.latest_ts_utc_ms = health_hr_buckets.latest_ts_utc_ms AND (
                      excluded.sample_count > health_hr_buckets.sample_count
                      OR (?9 = 1 AND excluded.sample_count = health_hr_buckets.sample_count AND (
                          excluded.latest_bpm != health_hr_buckets.latest_bpm
                          OR excluded.avg_bpm != health_hr_buckets.avg_bpm
                          OR excluded.min_bpm != health_hr_buckets.min_bpm
                          OR excluded.max_bpm != health_hr_buckets.max_bpm))))`
            )
            .bind(
              b.date_iso,
              b.bucket_utc_ms,
              b.latest_ts_utc_ms,
              b.latest_bpm,
              b.avg_bpm,
              b.min_bpm,
              b.max_bpm,
              b.sample_count,
              snapshot ? 1 : 0
            )
        );
      }
      for (let i = 0; i < hrStatements.length; i += 40) {
        await db.batch(hrStatements.slice(i, i + 40));
      }
    }
  }

  // Calories
  if (Array.isArray(body.active_calories)) {
    const sum = body.active_calories.reduce((acc, item) => {
      const val =
        item && typeof item === "object"
          ? Number((item as Record<string, unknown>).calories ?? 0)
          : 0;
      return acc + (Number.isFinite(val) ? val : 0);
    }, 0);
    activeCalories = Math.max(activeCalories ?? 0, Math.round(sum * 10) / 10);
  } else if (type === "calories" || type === "active_calories") {
    const add = Number(data.calories ?? data.total ?? 0);
    if (Number.isFinite(add) && add >= 0) {
      activeCalories = Math.round(((activeCalories ?? 0) + add) * 10) / 10;
    }
  }

  if (Array.isArray(body.total_calories)) {
    const sum = body.total_calories.reduce((acc, item) => {
      const val =
        item && typeof item === "object"
          ? Number((item as Record<string, unknown>).calories ?? 0)
          : 0;
      return acc + (Number.isFinite(val) ? val : 0);
    }, 0);
    totalCalories = Math.max(totalCalories ?? 0, Math.round(sum * 10) / 10);
  }

  // Distance
  const distVal = nullableFinite(body.distance_m ?? body.distance ?? data.distance_m);
  if (distVal !== null && distVal >= 0) {
    distanceM = Math.max(distanceM ?? 0, distVal);
  }

  // SpO2 / blood oxygen
  if (Array.isArray(body.spo2) && body.spo2.length > 0) {
    const last = body.spo2[body.spo2.length - 1] as Record<string, unknown>;
    const v = nullableFinite(last?.value ?? last?.spo2);
    if (v !== null && v > 0 && v <= 100) {
      spo2Latest = v;
      spo2UtcMs = parseTimestampMs(last?.timestamp ?? last?.ts ?? last?.time) ?? nowMs;
    }
  } else {
    const spo2Obj =
      body.spo2 && typeof body.spo2 === "object" ? (body.spo2 as Record<string, unknown>) : null;
    const spo2Val = nullableFinite(spo2Obj?.value ?? spo2Obj?.avg ?? body.spo2 ?? body.blood_oxygen);
    if (spo2Val !== null && spo2Val > 0 && spo2Val <= 100) {
      spo2Latest = spo2Val;
      spo2UtcMs = nowMs;
    }
  }

  // Stress
  const stressObj =
    body.stress && typeof body.stress === "object" ? (body.stress as Record<string, unknown>) : null;
  const stressVal = nullableFinite(stressObj?.value ?? stressObj?.avg ?? body.stress);
  if (stressVal !== null && stressVal > 0 && stressVal <= 100) {
    stressLatest = Math.round(stressVal);
  }

  // Band battery & explicit band update timestamp
  const bandBatVal = nullableFinite(
    body.band_battery_pct ?? body.battery_pct ?? body.device_battery ?? data.band_battery_pct
  );
  if (bandBatVal !== null && bandBatVal >= 0 && bandBatVal <= 100) {
    bandBatteryPct = Math.round(bandBatVal);
    bandUpdatedUtcMs = nowMs;
  }
  const explicitBandUpdated = parseTimestampMs(body.band_updated_utc_ms ?? data.band_updated_utc_ms);
  if (explicitBandUpdated !== null) {
    bandUpdatedUtcMs = Math.max(bandUpdatedUtcMs ?? 0, explicitBandUpdated);
  } else if (
    bandUpdatedUtcMs === null &&
    (steps > 0 ||
      spo2Latest !== null ||
      stressLatest !== null ||
      body.heart_rate !== undefined ||
      body.sleep !== undefined ||
      type === "heart_rate" ||
      type === "sleep")
  ) {
    bandUpdatedUtcMs = nowMs;
  }

  // Workouts (merge by id)
  if (Array.isArray(body.workouts)) {
    const byId = new Map<string, Record<string, unknown>>();
    for (const w of workouts) {
      if (typeof w.id === "string") byId.set(w.id, w);
    }
    for (const rawW of body.workouts) {
      if (rawW && typeof rawW === "object" && !Array.isArray(rawW)) {
        const w = rawW as Record<string, unknown>;
        if (typeof w.id === "string") byId.set(w.id, w);
      }
    }
    workouts = [...byId.values()].slice(0, 128);
  }

  const nextHourlyJson = JSON.stringify(hourlySteps);
  const nextWorkoutsJson = JSON.stringify(workouts);
  const dailyChanged =
    !existingDaily ||
    existingDaily.steps !== steps ||
    existingDaily.hourly_steps_json !== nextHourlyJson ||
    existingDaily.active_calories !== activeCalories ||
    existingDaily.total_calories !== totalCalories ||
    existingDaily.distance_m !== distanceM ||
    existingDaily.resting_hr !== restingHr ||
    existingDaily.spo2_latest !== spo2Latest ||
    existingDaily.spo2_utc_ms !== spo2UtcMs ||
    existingDaily.stress_latest !== stressLatest ||
    existingDaily.band_battery_pct !== bandBatteryPct ||
    existingDaily.band_updated_utc_ms !== bandUpdatedUtcMs ||
    existingDaily.workouts_json !== nextWorkoutsJson;

  if (dailyChanged) {
    await db
      .prepare(
        `INSERT INTO health_daily
          (date_iso, steps, hourly_steps_json, active_calories, total_calories, distance_m, resting_hr, spo2_latest, spo2_utc_ms, stress_latest, band_battery_pct, band_updated_utc_ms, workouts_json, updated_utc_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
         ON CONFLICT(date_iso) DO UPDATE SET
           steps = excluded.steps,
           hourly_steps_json = excluded.hourly_steps_json,
           active_calories = excluded.active_calories,
           total_calories = excluded.total_calories,
           distance_m = excluded.distance_m,
           resting_hr = excluded.resting_hr,
           spo2_latest = excluded.spo2_latest,
           spo2_utc_ms = excluded.spo2_utc_ms,
           stress_latest = excluded.stress_latest,
           band_battery_pct = excluded.band_battery_pct,
           band_updated_utc_ms = excluded.band_updated_utc_ms,
           workouts_json = excluded.workouts_json,
           updated_utc_ms = excluded.updated_utc_ms`
      )
      .bind(
        dateIso,
        steps,
        nextHourlyJson,
        activeCalories,
        totalCalories,
        distanceM,
        restingHr,
        spo2Latest,
        spo2UtcMs,
        stressLatest,
        bandBatteryPct,
        bandUpdatedUtcMs,
        nextWorkoutsJson,
        nowMs
      )
      .run();
  }

  return { date: dateIso, updated_dates: [...touchedDates] };
}

export async function readHealthCompat(
  db: D1Database,
  days: number,
  type: string,
  tz: string = DEFAULT_TIMEZONE
): Promise<Array<Record<string, unknown>>> {
  const clampedDays = Math.min(62, Math.max(1, days || 7));
  const now = new Date();
  const dateList: string[] = [];
  for (let i = 0; i < clampedDays; i += 1) {
    const dt = new Date(now.getTime() - i * 86_400_000);
    dateList.push(formatLocalDate(dt, tz));
  }

  const results: Array<Record<string, unknown>> = [];
  for (const dateIso of dateList) {
    const daily = await db
      .prepare("SELECT * FROM health_daily WHERE date_iso = ?1")
      .bind(dateIso)
      .first<HealthDailyRow>();
    const hrRows = await db
      .prepare(
        "SELECT bucket_utc_ms, latest_ts_utc_ms, latest_bpm, avg_bpm, min_bpm, max_bpm FROM health_hr_buckets WHERE date_iso = ?1 ORDER BY bucket_utc_ms ASC"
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
        "SELECT start_utc_ms, end_utc_ms, duration_min, deep_min, light_min, rem_min, awake_min, score, source FROM sleep_sessions WHERE wake_date_iso = ?1 ORDER BY end_utc_ms ASC"
      )
      .bind(dateIso)
      .all<{
        start_utc_ms: number;
        end_utc_ms: number;
        duration_min: number;
        deep_min: number;
        light_min: number;
        rem_min: number;
        awake_min: number;
        score: number;
        source: string;
      }>();

    if (!daily && (hrRows.results?.length ?? 0) === 0 && (sleepRows.results?.length ?? 0) === 0) {
      continue;
    }

    const record: Record<string, unknown> = { date: dateIso };
    if (type === "all" || type === "steps") {
      record.steps = { total: daily?.steps ?? 0 };
    }
    if (type === "all" || type === "heart_rate") {
      const samples = (hrRows.results ?? []).map((r) => ({
        ts: new Date(r.latest_ts_utc_ms).toISOString(),
        bpm: r.latest_bpm,
        avg_bpm: r.avg_bpm,
        min_bpm: r.min_bpm,
        max_bpm: r.max_bpm,
      }));
      const avg =
        samples.length > 0
          ? Math.round(samples.reduce((s, x) => s + x.bpm, 0) / samples.length)
          : undefined;
      record.heart_rate = {
        samples,
        ...(avg !== undefined ? { avg } : {}),
        ...(daily?.resting_hr != null ? { resting: daily.resting_hr } : {}),
      };
    }
    if (type === "all" || type === "sleep") {
      const sessions = sleepRows.results ?? [];
      if (sessions.length > 0) {
        record.sleep_sessions = sessions;
        record.sleep = {
          duration_min: sessions.reduce((s, x) => s + x.duration_min, 0),
          deep_min: sessions.reduce((s, x) => s + x.deep_min, 0),
          light_min: sessions.reduce((s, x) => s + x.light_min, 0),
          rem_min: sessions.reduce((s, x) => s + x.rem_min, 0),
          awake_min: sessions.reduce((s, x) => s + x.awake_min, 0),
          start: new Date(sessions[0].start_utc_ms).toISOString(),
          end: new Date(sessions[sessions.length - 1].end_utc_ms).toISOString(),
          score: sessions[sessions.length - 1].score,
        };
      }
    }
    results.push(record);
  }
  return results;
}

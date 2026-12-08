import { DEFAULT_TIMEZONE, formatLocalDate } from "./tz";

export interface IncomingPointEvent {
  id?: string;
  utc_ms: number;
  kind?: string;
  label: string;
  detail?: string;
}

export interface IncomingActivitySegment {
  start_utc_ms: number;
  end_utc_ms: number;
  app_name: string;
  title?: string;
  category?: string;
  plan_id?: string;
  plan_name?: string;
  is_idle?: boolean;
  is_blacklisted?: boolean;
}

export interface IncomingLocationLog {
  id?: string;
  utc_ms: number;
  lat?: number | null;
  lng?: number | null;
  accuracy_m?: number | null;
  place_name?: string;
  redacted_area?: string;
}

function cleanString(value: unknown, maxLen = 256): string {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, maxLen);
}

function cleanInt(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const num = Number(value);
  return Number.isFinite(num) ? Math.round(num) : null;
}

function cleanFloat(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

export async function ingestHeartbeat(
  db: D1Database,
  rawBody: unknown,
  tz: string = DEFAULT_TIMEZONE,
  nowMs: number = Date.now()
): Promise<{ ok: true; device_id: string; last_seen_utc_ms: number; point_events: number }> {
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new Error("Request body must be a JSON object");
  }
  const body = rawBody as Record<string, unknown>;
  const deviceId = cleanString(body.device_id, 64);
  if (!deviceId) {
    throw new Error("device_id is required");
  }

  const name = cleanString(body.name, 64) || deviceId;
  const platform = cleanString(body.platform, 32).toLowerCase() || "windows";
  const lastSeenMs = cleanInt(body.utc_ms) ?? nowMs;
  const batteryPctRaw = cleanInt(body.battery_pct);
  const batteryPct =
    batteryPctRaw !== null && batteryPctRaw >= 0 && batteryPctRaw <= 100 ? batteryPctRaw : null;
  const isCharging = body.is_charging ? 1 : 0;
  const isIdle = body.is_idle ? 1 : 0;
  const currentApp = cleanString(body.current_app, 128);
  const currentTitle = cleanString(body.current_title, 256);
  const status = cleanString(body.status, 32) || (isIdle ? "idle" : "online");

  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO devices
          (device_id, name, platform, last_seen_utc_ms, battery_pct, is_charging, current_app, current_title, is_idle, status, updated_utc_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
         ON CONFLICT(device_id) DO UPDATE SET
           name = excluded.name,
           platform = excluded.platform,
           last_seen_utc_ms = excluded.last_seen_utc_ms,
           battery_pct = COALESCE(excluded.battery_pct, devices.battery_pct),
           is_charging = excluded.is_charging,
           current_app = excluded.current_app,
           current_title = excluded.current_title,
           is_idle = excluded.is_idle,
           status = excluded.status,
           updated_utc_ms = excluded.updated_utc_ms`
      )
      .bind(
        deviceId,
        name,
        platform,
        lastSeenMs,
        batteryPct,
        isCharging,
        currentApp,
        currentTitle,
        isIdle,
        status,
        nowMs
      ),
  ];

  // Optional band battery piggybacked on Android/companion heartbeat
  const bandBatteryRaw = cleanInt(body.band_battery_pct);
  if (bandBatteryRaw !== null && bandBatteryRaw >= 0 && bandBatteryRaw <= 100) {
    const dateIso = formatLocalDate(new Date(lastSeenMs), tz);
    statements.push(
      db
        .prepare(
          `INSERT INTO health_daily (date_iso, band_battery_pct, band_updated_utc_ms, updated_utc_ms)
           VALUES (?1, ?2, ?3, ?4)
           ON CONFLICT(date_iso) DO UPDATE SET
             band_battery_pct = excluded.band_battery_pct,
             band_updated_utc_ms = excluded.band_updated_utc_ms,
             updated_utc_ms = excluded.updated_utc_ms`
        )
        .bind(dateIso, bandBatteryRaw, lastSeenMs, nowMs)
    );
  }

  let eventCount = 0;
  if (Array.isArray(body.point_events)) {
    for (const rawEv of body.point_events.slice(0, 64)) {
      if (!rawEv || typeof rawEv !== "object") continue;
      const ev = rawEv as Record<string, unknown>;
      const utcMs = cleanInt(ev.utc_ms) ?? lastSeenMs;
      const kind = cleanString(ev.kind, 48) || "unlock";
      const label = cleanString(ev.label, 128);
      if (!label) continue;
      const detail = cleanString(ev.detail, 256);
      const id = cleanString(ev.id, 96) || `${deviceId}:${utcMs}:${kind}`;
      const dateIso = formatLocalDate(new Date(utcMs), tz);
      statements.push(
        db
          .prepare(
            `INSERT INTO point_events (id, device_id, date_iso, utc_ms, kind, label, detail, created_utc_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(id) DO UPDATE SET
               label = excluded.label,
               detail = excluded.detail`
          )
          .bind(id, deviceId, dateIso, utcMs, kind, label, detail, nowMs)
      );
      eventCount += 1;
    }
  }

  await db.batch(statements);
  return { ok: true, device_id: deviceId, last_seen_utc_ms: lastSeenMs, point_events: eventCount };
}

export async function ingestActivity(
  db: D1Database,
  rawBody: unknown,
  tz: string = DEFAULT_TIMEZONE,
  nowMs: number = Date.now()
): Promise<{ ok: true; device_id: string; segments: number; locations: number }> {
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new Error("Request body must be a JSON object");
  }
  const body = rawBody as Record<string, unknown>;
  const deviceId = cleanString(body.device_id, 64);
  if (!deviceId) {
    throw new Error("device_id is required");
  }

  const deviceName = cleanString(body.device_name ?? body.name, 64) || deviceId;
  const platform = cleanString(body.platform, 32).toLowerCase() || "windows";

  const statements: D1PreparedStatement[] = [];
  let segCount = 0;

  // Ensure device exists even if /api/activity arrives before /api/heartbeat
  statements.push(
    db
      .prepare(
        `INSERT INTO devices
          (device_id, name, platform, last_seen_utc_ms, updated_utc_ms)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(device_id) DO NOTHING`
      )
      .bind(deviceId, deviceName, platform, nowMs, nowMs)
  );

  if (Array.isArray(body.segments)) {
    for (const rawSeg of body.segments.slice(0, 500)) {
      if (!rawSeg || typeof rawSeg !== "object") continue;
      const seg = rawSeg as Record<string, unknown>;
      const startMs = cleanInt(seg.start_utc_ms);
      const endMs = cleanInt(seg.end_utc_ms);
      if (startMs === null || endMs === null || endMs <= startMs) continue;

      const isBlacklisted = seg.is_blacklisted ? 1 : 0;
      const isIdle = seg.is_idle ? 1 : 0;
      const appName = isBlacklisted
        ? "私密活动"
        : cleanString(seg.app_name, 128) || (isIdle ? "空闲" : "未知应用");
      const title = isBlacklisted ? "" : cleanString(seg.title, 256);
      const category = cleanString(seg.category, 64);
      const planId = cleanString(seg.plan_id, 64);
      const planName = isBlacklisted ? "私密活动" : cleanString(seg.plan_name, 64);
      const dateIso = formatLocalDate(new Date(startMs), tz);

      statements.push(
        db
          .prepare(
            `INSERT INTO activity_segments
              (device_id, start_utc_ms, end_utc_ms, date_iso, app_name, title, category, plan_id, plan_name, is_idle, is_blacklisted, updated_utc_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
             ON CONFLICT(device_id, start_utc_ms) DO UPDATE SET
               end_utc_ms = MAX(activity_segments.end_utc_ms, excluded.end_utc_ms),
               app_name = excluded.app_name,
               title = excluded.title,
               category = excluded.category,
               plan_id = excluded.plan_id,
               plan_name = excluded.plan_name,
               is_idle = excluded.is_idle,
               is_blacklisted = excluded.is_blacklisted,
               updated_utc_ms = excluded.updated_utc_ms
             WHERE excluded.end_utc_ms > activity_segments.end_utc_ms
                OR excluded.app_name != activity_segments.app_name
                OR excluded.title != activity_segments.title
                OR excluded.is_idle != activity_segments.is_idle
                OR excluded.is_blacklisted != activity_segments.is_blacklisted`
          )
          .bind(
            deviceId,
            startMs,
            endMs,
            dateIso,
            appName,
            title,
            category,
            planId,
            planName,
            isIdle,
            isBlacklisted,
            nowMs
          )
      );
      segCount += 1;
    }
  }

  let locCount = 0;
  if (Array.isArray(body.location_logs)) {
    for (const rawLoc of body.location_logs.slice(0, 200)) {
      if (!rawLoc || typeof rawLoc !== "object") continue;
      const loc = rawLoc as Record<string, unknown>;
      const utcMs = cleanInt(loc.utc_ms);
      if (utcMs === null) continue;
      const id = cleanString(loc.id, 96) || `${deviceId}:loc:${utcMs}`;
      const dateIso = formatLocalDate(new Date(utcMs), tz);
      const lat = cleanFloat(loc.lat);
      const lng = cleanFloat(loc.lng);
      const accuracyM = cleanFloat(loc.accuracy_m);
      const placeName = cleanString(loc.place_name, 128);
      const redactedArea = cleanString(loc.redacted_area, 64);

      statements.push(
        db
          .prepare(
            `INSERT INTO location_logs
              (id, device_id, date_iso, utc_ms, lat, lng, accuracy_m, place_name, redacted_area, created_utc_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
             ON CONFLICT(id) DO UPDATE SET
               place_name = excluded.place_name,
               redacted_area = excluded.redacted_area,
               lat = excluded.lat,
               lng = excluded.lng,
               accuracy_m = excluded.accuracy_m`
          )
          .bind(id, deviceId, dateIso, utcMs, lat, lng, accuracyM, placeName, redactedArea, nowMs)
      );
      locCount += 1;
    }
  }

  if (statements.length > 0) {
    // D1 batch handles up to hundreds of prepared statements cleanly
    for (let i = 0; i < statements.length; i += 100) {
      await db.batch(statements.slice(i, i + 100));
    }
  }

  return { ok: true, device_id: deviceId, segments: segCount, locations: locCount };
}

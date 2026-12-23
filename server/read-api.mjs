import { readdirSync, statSync } from "node:fs";
import { browserRange, browserSegments } from "./browser.mjs";
import { readHealthCompat } from "./domain/health.ts";
import { monitorRoute, queryMonitor } from "./domain/monitor.ts";
import { transaction } from "./database.mjs";
import { dayHours } from "../shared/activity.mjs";
import { isValidDateIso, resolveDateIso } from "./domain/tz.ts";

function rangeValue(raw, fallback) {
  const value = Number(raw ?? fallback);
  return Number.isSafeInteger(value) ? value : null;
}

export function createReadApi({ sql, tz, backupDir }) {
  function diagnostics() {
    const devices = sql.prepare(
      "SELECT device_id,name,platform,last_seen_utc_ms,status FROM devices ORDER BY platform,device_id"
    ).all();
    const health = sql.prepare(
      "SELECT max(latest_ts_utc_ms) AS latest_hr_ms, count(*) AS hr_buckets FROM health_hr_buckets"
    ).get();
    const newestActivity = sql.prepare(
      "SELECT max(end_utc_ms) AS latest_activity_ms FROM activity_segments"
    ).get();
    let backups = [];
    try {
      backups = readdirSync(backupDir)
        .filter((name) => /^koma-\d{8}-\d{6}(?:-\d{6})?\.db$/.test(name))
        .map((name) => ({ name, mtime_ms: statSync(`${backupDir}/${name}`).mtimeMs }))
        .sort((a, b) => b.mtime_ms - a.mtime_ms);
    } catch {
      // A missing backup directory is a valid empty state.
    }
    const now = Date.now();
    return {
      ok: true,
      generated_utc_ms: now,
      devices,
      health: {
        ...health,
        latest_hr_age_ms: health.latest_hr_ms ? now - health.latest_hr_ms : null,
      },
      latest_activity_ms: newestActivity.latest_activity_ms,
      latest_activity_age_ms: newestActivity.latest_activity_ms
        ? now - newestActivity.latest_activity_ms
        : null,
      backups: { count: backups.length, latest: backups[0] || null },
    };
  }

  function browserSummary(from, to, deviceId) {
    const result = browserRange(sql, from, to, deviceId);
    const { segments: _segments, ...summary } = result;
    return summary;
  }

  function monitor(route, dateIso, deviceId) {
    const result = queryMonitor(sql, route, dateIso, deviceId, tz);
    if (route.mode === "private" && route.view !== "overview") {
      const hours = dayHours(dateIso, tz);
      result.browser_segments = browserSegments(sql, hours[0], hours[24], deviceId);
    }
    return result;
  }

  function health(days, type) {
    return readHealthCompat(sql, days, type, tz);
  }

  async function privateRead(pathWithQuery) {
    const url = new URL(pathWithQuery, "http://localhost");
    const path = url.pathname;
    const date = url.searchParams.get("date");
    if (date && !isValidDateIso(date)) throw Error("Invalid date");
    const day = resolveDateIso(date, tz);
    const deviceId = url.searchParams.get("device_id") || null;
    return transaction(sql, () => {
      if (path === "/v1/diagnostics") return diagnostics();
      if (path === "/v1/browser/summary") {
        const hours = dayHours(day, tz);
        const from = rangeValue(url.searchParams.get("from"), hours[0]);
        const to = rangeValue(url.searchParams.get("to"), hours[24]);
        if (from === null || to === null || from < 0 || to <= from || to - from > 31 * 86_400_000) {
          throw Error("invalid range");
        }
        return browserSummary(from, to, deviceId);
      }
      const route = monitorRoute(path);
      if (route?.mode === "private") return monitor(route, day, deviceId);
      return null;
    });
  }

  return { diagnostics, browserSummary, monitor, health, privateRead };
}

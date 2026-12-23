// @ts-check
// Shared by the Worker, browser and Node (including the unbundled stdio MCP server).
const aliases = new Map(Object.entries({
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
}));

/** @param {string} rawName */
export function appDisplayName(rawName) {
  const name = rawName.trim().replace(/\.(exe|app|lnk|msi)$/i, "");
  return aliases.get(name.toLowerCase()) ?? name;
}

/** @param {{platform?: string}} device */
export function isActivityDevice(device) {
  return !/^(band|watch|wearable|手环)$/i.test(device.platform?.trim() ?? "");
}

/** @typedef {{device_total_ms:number, active_ms:number, duplicate_ms:number, hourly_active_ms:number[]}} ActivityStats */
/** @typedef {{app_name:string, duration_ms:number, pct:number}} AppBreakdownItem */
/** @typedef {{app_name: string, duration_ms: number, is_idle?: boolean, is_blacklisted?: boolean}} AppTime */
/** @typedef {AppTime & {device_id: string, platform?: string, start_utc_ms: number, end_utc_ms: number, hour: number}} Segment */

/** @param {Pick<AppTime, 'app_name' | 'is_blacklisted'>} item */
export function activityName(item) {
  return item.is_blacklisted ? "私密活动" : appDisplayName(item.app_name) || "应用活动";
}

/** @param {AppTime[]} items @returns {AppBreakdownItem[]} */
export function appBreakdown(items) {
  /** @type {Map<string, number>} */
  const grouped = new Map();
  let total = 0;
  for (const item of items) {
    if (item.is_idle || item.duration_ms <= 0) continue;
    const name = activityName(item);
    grouped.set(name, (grouped.get(name) ?? 0) + item.duration_ms);
    total += item.duration_ms;
  }
  return [...grouped].map(([app_name, duration_ms]) => ({
    app_name, duration_ms, pct: Math.round(duration_ms / total * 100),
  })).sort((a, b) => b.duration_ms - a.duration_ms || (a.app_name < b.app_name ? -1 : 1));
}

const HOUR = 3600000;
const DAY = 24 * HOUR;
/** @type {{date: string, tz: string, hours: readonly number[]} | undefined} */
let cachedDay;

/**
 * UTC boundaries of the 24 local clock hours plus next midnight. A skipped hour
 * spans zero milliseconds and a repeated hour includes both occurrences.
 * @param {string} date @param {string} tz
 */
export function dayHours(date, tz) {
  if (cachedDay?.date === date && cachedDay.tz === tz) return cachedDay.hours;
  const clock = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric",
    hour: "numeric", minute: "numeric", second: "numeric",
  });
  /** @param {number} ms */
  function offset(ms) {
    const p = Object.fromEntries(clock.formatToParts(ms).map(({type, value}) => [type, Number(value)]));
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - ms;
  }
  const midnight = Date.parse(date + "T00:00:00Z");
  // Bracket every UTC instant that can fall on this local date, even when the
  // offset changes at midnight. Locate a zone transition to the second if present.
  let left = midnight - DAY, right = midnight + 2 * DAY;
  const before = offset(left), after = offset(right);
  if (before !== after) {
    while (right - left > 1000) {
      const middle = Math.floor((left + right) / 2000) * 1000;
      if (offset(middle) === before) left = middle;
      else right = middle;
    }
  }
  const hours = Object.freeze(Array.from({length: 25}, (_, h) => {
    const local = midnight + h * HOUR;
    return local - before < right ? local - before : Math.max(right, local - after);
  }));
  cachedDay = {date, tz, hours};
  return hours;
}

/** @template {Segment} T
 * @param {T} item @param {number} start @param {number} end @param {number} hour
 * @returns {T}
 */
function slice(item, start, end, hour) {
  if (item.start_utc_ms === start && item.end_utc_ms === end && item.hour === hour && item.duration_ms === end - start) return item;
  return {...item, start_utc_ms: start, end_utc_ms: end, duration_ms: end - start, hour};
}

/** @param {readonly number[]} hours @param {number} ms */
function hourAt(hours, ms) {
  let low = 0, high = 24;
  while (low + 1 < high) {
    const mid = (low + high) >> 1;
    if (ms < hours[mid]) high = mid;
    else low = mid;
  }
  return low;
}

/** Add a span in start order, including intervals nested inside the preceding span.
 * @param {{start:number, end:number}[]} spans @param {number} start @param {number} end
 */
export function appendActiveSpan(spans, start, end) {
  const last = spans.at(-1);
  if (last && last.end >= start) last.end = Math.max(last.end, end);
  else spans.push({start, end});
}

/** @template {Segment} T
 * @param {T[]} items @param {readonly number[]} hours
 */
export function summarizeDay(items, hours) {
  /** @type {T[]} */
  const segments = [];
  /** @type {Map<string, number>} */
  const byDevice = new Map();
  let device_total_ms = 0;
  for (const item of items) {
    const start = Math.max(hours[0], item.start_utc_ms);
    const end = Math.min(hours[24], item.end_utc_ms);
    if (end <= start || !isActivityDevice(item)) continue;
    segments.push(slice(item, start, end, hourAt(hours, start)));
    if (item.is_idle) continue;
    device_total_ms += end - start;
    byDevice.set(item.device_id, (byDevice.get(item.device_id) ?? 0) + (end - start));
  }
  segments.sort((a, b) => a.start_utc_ms - b.start_utc_ms);
  /** @type {{start:number, end:number}[]} */
  const spans = [];
  for (const s of segments) {
    if (!s.is_idle) appendActiveSpan(spans, s.start_utc_ms, s.end_utc_ms);
  }
  /** @type {number[]} */
  const hourly_active_ms = Array(24).fill(0);
  let active_ms = 0;
  for (const {start, end} of spans) {
    active_ms += end - start;
    for (let h = hourAt(hours, start); hours[h] < end; h++) {
      hourly_active_ms[h] += Math.min(end, hours[h + 1]) - Math.max(start, hours[h]);
    }
  }
  /** @type {ActivityStats} */
  const activity_stats = {device_total_ms, active_ms, duplicate_ms: device_total_ms - active_ms, hourly_active_ms};
  return {segments, byDevice, app_breakdown: appBreakdown(segments), activity_stats};
}

/** Clock-hour buckets contain clipped copies. The day timeline stays intact.
 * @template {Segment} T
 * @param {T[]} segments @param {readonly number[]} hours
 */
export function hourlyActivities(segments, hours) {
  /** @type {Map<number, {hour:number, total_ms:number, items:T[]}>} */
  const buckets = new Map();
  for (let i = segments.length - 1; i >= 0; i--) {
    const item = segments[i];
    for (let h = item.hour; hours[h] < item.end_utc_ms; h++) {
      const start = Math.max(item.start_utc_ms, hours[h]);
      const end = Math.min(item.end_utc_ms, hours[h + 1]);
      if (end <= start) continue;
      const bucket = buckets.get(h) ?? {hour: h, total_ms: 0, items: []};
      bucket.items.push(slice(item, start, end, h));
      if (!item.is_idle) bucket.total_ms += end - start;
      buckets.set(h, bucket);
    }
  }
  return [...buckets.values()].sort((a, b) => b.hour - a.hour);
}

/** Filter the original records for display and CSV, but rank only the overlap.
 * @template {Segment} T
 * @param {T[]} segments @param {readonly number[]} hours @param {number | null} hour
 */
export function selectActivity(segments, hours, hour) {
  const from = hours[hour ?? 0], to = hours[hour === null ? 24 : hour + 1];
  /** @type {T[]} */
  const items = [];
  /** @type {T[]} */
  const clipped = [];
  for (const item of segments) {
    const start = Math.max(item.start_utc_ms, from), end = Math.min(item.end_utc_ms, to);
    if (end <= start) continue;
    items.push(item);
    if (!item.is_idle) clipped.push(slice(item, start, end, hour ?? item.hour));
  }
  return {items, breakdown: appBreakdown(clipped)};
}

/** Use raw swimlanes for older Collectors that returned a partial app ranking.
 * @param {{date:string, tz:string, swimlanes:{segments:Segment[]}[], activity_stats?:ActivityStats, app_breakdown:AppBreakdownItem[]}} day
 */
export function reviewDay(day) {
  if (day.activity_stats) return {activity_stats: day.activity_stats, app_breakdown: day.app_breakdown};
  return summarizeDay(day.swimlanes.flatMap(lane => lane.segments), dayHours(day.date, day.tz));
}

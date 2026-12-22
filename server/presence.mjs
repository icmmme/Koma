import { isIPv6 } from "node:net";

const MIN = 60000;
const DAY = 1440 * MIN;
const OFFSET = 480 * MIN;
const rounded = ms => Math.round(ms / MIN);
const duration = ms => Math.round(ms / MIN * 100) / 100;

export function shanghaiIso(ms) {
  return new Date(ms + OFFSET).toISOString().slice(0, 19) + "+08:00";
}

const categories = {
  dev: ["github.com", "gitlab.com", "gitee.com", "stackoverflow.com", "npmjs.com", "developer.mozilla.org", "csdn.net", "juejin.cn"],
  ai: ["openai.com", "chatgpt.com", "claude.ai", "gemini.google.com", "deepseek.com", "kimi.com", "kimi.moonshot.cn", "doubao.com", "perplexity.ai"],
  video: ["youtube.com", "youtu.be", "bilibili.com", "douyin.com", "netflix.com", "v.qq.com", "iqiyi.com", "youku.com"],
  social: ["x.com", "twitter.com", "weibo.com", "reddit.com", "xiaohongshu.com", "facebook.com", "instagram.com", "discord.com"],
  reading: ["zhihu.com", "wikipedia.org", "medium.com", "weread.qq.com", "mp.weixin.qq.com", "sspai.com", "substack.com"],
  shopping: ["taobao.com", "jd.com", "tmall.com", "amazon.com", "pinduoduo.com"]
};

// Accept hostnames only. Never interpret a URL as a domain.
function hostname(value) {
  if (typeof value !== "string" || value.length > 253) return "";
  const host = value.toLowerCase().replace(/\.$/, "");
  if (/^\[[a-f0-9:.]+\]$/.test(host) && isIPv6(host.slice(1,-1))) return host;
  return host.split(".").every(s => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s)) ? host : "";
}

export function classifyDomain(domain) {
  const host = hostname(domain);
  for (const [category, roots] of Object.entries(categories)) {
    if (roots.some(root => host === root || host.endsWith("." + root))) return category;
  }
  return "other";
}

function collect(days, from, to, {deviceId, keepPrivateTime = false}) {
  const rows = [];
  function append(s, lane) {
    const device_id = s.device_id ?? lane?.device_id;
    if (!device_id || (deviceId && deviceId !== device_id)) return;
    if (s.is_blacklisted && !(lane && keepPrivateTime)) return;
    if (!Number.isFinite(s.start_utc_ms) || !Number.isFinite(s.end_utc_ms)) return;
    const start = Math.max(from, s.start_utc_ms), end = Math.min(to, s.end_utc_ms);
    if (end <= start) return;
    if (lane) {
      if (lane.platform === "band" || s.platform === "band") return;
      rows.push({kind:"app", device_id, start, end,
        app_name:s.is_blacklisted ? "" : s.app_name || "", is_idle:Boolean(s.is_idle)});
    } else {
      const domain = hostname(s.domain);
      if (domain && !s.is_idle) rows.push({kind:"site", device_id, start, end, domain,
        category:classifyDomain(domain), audible:Boolean(s.media_playing ?? s.audible)});
    }
  }
  for (const day of days) {
    for (const lane of day?.swimlanes ?? []) {
      for (const s of lane.segments ?? []) append(s, lane);
    }
    for (const s of day?.browser_segments ?? []) append(s);
  }
  rows.sort((a,b) => a.start - b.start || a.end - b.end);
  const last = new Map(), merged = [];
  for (const row of rows) {
    const key = row.kind + ":" + row.device_id;
    const prev = last.get(key);
    if (prev && prev.end >= row.start && (row.kind === "app"
      ? prev.app_name === row.app_name && prev.is_idle === row.is_idle
      : prev.domain === row.domain && prev.audible === row.audible)) {
      prev.end = Math.max(prev.end, row.end);
    } else {
      merged.push(row);
      last.set(key, row);
    }
  }
  return merged;
}

export function buildRecentActivity({nowMs, minutes = 120, deviceId, days = []}) {
  minutes = Number.isFinite(minutes) ? Math.max(5, Math.min(480, Math.trunc(minutes))) : 120;
  const from = nowMs - minutes * MIN;
  const rows = collect(days, from, nowMs, {deviceId});
  return {
    from:shanghaiIso(from), to:shanghaiIso(nowMs), minutes, device_id:deviceId || null,
    total_count:rows.length, truncated:rows.length > 40,
    items:rows.slice(-40).map(({start,end,...fields}) => ({
      ...fields, start:shanghaiIso(start), end:shanghaiIso(end), duration_min:duration(end-start)
    }))
  };
}

function summarize(rows, now, window_min = 30) {
  const from = now - window_min * MIN;
  const apps = new Map(), sites = new Map();
  let audible = false;
  for (const row of rows) {
    if (row.end <= from || row.is_idle) continue;
    const ms = row.end - Math.max(row.start, from);
    if (row.kind === "app") {
      if (!row.app_name) continue;
      const app = apps.get(row.app_name) ?? {app_name:row.app_name, ms:0};
      app.ms += ms;
      apps.set(row.app_name, app);
    } else {
      const site = sites.get(row.domain) ?? {domain:row.domain, category:row.category, ms:0, audible:false};
      site.ms += ms;
      site.audible ||= row.audible;
      audible ||= row.audible;
      sites.set(row.domain, site);
    }
  }
  if (!apps.size && !sites.size && window_min === 30) return summarize(rows, now, 60);
  const top = map => [...map.values()].sort((a,b) => b.ms-a.ms).slice(0,3)
    .map(({ms,...item}) => ({...item, duration_min:duration(ms)}));
  return {window_min, top_apps:top(apps), top_sites:top(sites), audible};
}

// Union overlapping intervals first. Short breaks join sessions but do not add active time.
function activeMinutes(active, now, midnight) {
  const spans = [];
  for (const {start,end} of active) {
    const last = spans.at(-1);
    if (last && last.end >= start) last.end = Math.max(last.end,end);
    else spans.push({start,end});
  }
  const nightStart = midnight + (now-midnight < 300*MIN ? -30 : 1410)*MIN;
  const late = spans.reduce((sum,{start,end}) => sum + Math.max(0,end-Math.max(start,nightStart)),0);
  let continuous = 0, cursor = now;
  for (const {start,end} of spans.reverse()) {
    if (cursor - end >= 15*MIN) break;
    continuous += end - start;
    cursor = start;
  }
  return {continuous_active_min:rounded(continuous), late_night_active_min:rounded(late)};
}

export function buildPresenceSnapshot({nowMs, overview = {}, todayDay = {}, yesterdayDay, diagnostics = {}}) {
  const midnight = Math.floor((nowMs + OFFSET) / DAY) * DAY - OFFSET;
  const hour = (nowMs - midnight) / (60*MIN);
  const age = ms => ms > 0 ? Math.max(0, (nowMs-ms)/MIN) : Infinity;
  const ageMin = ms => Number.isFinite(age(ms)) ? Math.round(age(ms)) : null;
  const warnings = [];
  function warn(source, ms, limit) {
    if (ageMin(ms) === null) warnings.push(source + "_missing");
    else if (age(ms) > limit) warnings.push(source + "_stale_" + ageMin(ms) + "m");
  }

  const byId = new Map();
  for (const list of [diagnostics.devices, todayDay.devices, overview.devices]) {
    for (const d of list ?? []) {
      const prev = byId.get(d.device_id);
      byId.set(d.device_id, {...prev,...d, last_seen_utc_ms:Math.max(prev?.last_seen_utc_ms || 0,d.last_seen_utc_ms || 0)});
    }
  }
  const all = [...byId.values()];
  const screens = all.filter(d => d.platform !== "band");
  // Private segments contribute anonymous time only, never names or timeline entries.
  const rows = collect([yesterdayDay,todayDay], midnight-DAY, nowMs, {keepPrivateTime:true})
    .filter(r => byId.get(r.device_id)?.platform !== "band");
  const active = rows.filter(r => r.kind === "app" && !r.is_idle);
  const lastActive = new Map();
  for (const d of screens) {
    warn(d.platform || "device", d.last_seen_utc_ms, 10);
    if (d.online && !d.is_idle) lastActive.set(d.device_id, nowMs);
    else if (d.is_idle === false && d.last_seen_utc_ms) lastActive.set(d.device_id, d.last_seen_utc_ms);
  }
  if (!screens.length) warnings.push("devices_missing");
  for (const r of active) lastActive.set(r.device_id, Math.max(lastActive.get(r.device_id) || 0,r.end));
  const latest = Math.max(0,...lastActive.values());
  const health = {...overview.health,...todayDay.health};
  const hr = health.hr_latest != null || health.hr_latest_utc_ms ? health : yesterdayDay?.health ?? health;
  const hrTime = hr.hr_latest_utc_ms ?? diagnostics.health?.latest_hr_ms;
  warn("hr", hrTime, 60);
  const lastSegment = rows.reduce((t,r) => r.kind === "app" ? Math.max(t,r.end) : t,0);
  warn("activity", diagnostics.latest_activity_ms ?? lastSegment, 30);

  const coversNow = s => s?.start_utc_ms <= nowMs && nowMs < s.end_utc_ms;
  const sleep = [health.sleep, yesterdayDay?.health?.sleep].find(coversNow) ?? health.sleep;
  const bandRecent = age(hrTime) <= 60 || age(health.band_updated_utc_ms) <= 60 ||
    all.some(d => d.platform === "band" && (d.online || age(d.last_seen_utc_ms) <= 60));
  const lastReport = Math.max(lastSegment,...screens.map(d => d.last_seen_utc_ms));
  const history = latest || lastReport;
  function infer() {
    if (age(latest) <= 5) return ["active","high"];
    if (coversNow(sleep) || health.awake_status === "asleep") return ["likely_sleeping","high"];
    if ((hour >= 23 || hour < 9) && history && age(latest) >= 45 && bandRecent)
      return ["likely_sleeping","medium"];
    if (screens.some(d => d.online && d.is_idle)) return ["idle","high"];
    if (history && age(latest) >= 15) {
      return ["away",age(lastReport) > 60 ? "low" : "medium"];
    }
    return ["unknown","low"];
  }
  const [presence,confidence] = infer();
  return {
    as_of:shanghaiIso(nowMs), presence, confidence,
    devices:all.map(d => ({
      device_id:d.device_id, name:d.name ?? "", platform:d.platform ?? "",
      online:Boolean(d.online), is_idle:Boolean(d.is_idle), last_active_age_min:ageMin(lastActive.get(d.device_id)),
      current_app:d.current_app || "", battery_pct:d.battery_pct ?? null, is_charging:Boolean(d.is_charging)
    })),
    recent_activity_30m:summarize(rows,nowMs),
    ...activeMinutes(active,nowMs,midnight),
    sleep_and_health:{
      sleep:sleep ? {
        duration_min:sleep.duration_min ?? null,
        start_local:sleep.start_utc_ms ? shanghaiIso(sleep.start_utc_ms) : null,
        end_local:sleep.end_utc_ms ? shanghaiIso(sleep.end_utc_ms) : null,
        deep_min:sleep.deep_min ?? null, rem_min:sleep.rem_min ?? null, score:sleep.score ?? null
      } : null,
      hr_latest:hr.hr_latest ?? null, hr_age_min:ageMin(hrTime), steps_today:health.steps ?? null
    },
    freshness_warnings:[...new Set(warnings)]
  };
}

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { buildPresenceSnapshot, buildRecentActivity, shanghaiIso } from "./presence.mjs";

export const READ_ONLY_ANNOTATIONS = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

export function createKomaMcpServer(api) {
  const text = value => ({content: [{type: "text", text: typeof value === "string" ? value : JSON.stringify(value,null,2)}]});
  function fetchDay(ms, deviceId) {
    const query = new URLSearchParams({date:shanghaiIso(ms).slice(0,10)});
    if (deviceId) query.set("device_id",deviceId);
    return api("/api/private/day?" + query);
  }
  const server = new McpServer({name: "koma", version: "0.3.0"});
server.registerTool("device_status", {description: "查看所有设备当前状态和最后上报时间", inputSchema: {}, annotations: READ_ONLY_ANNOTATIONS}, async () => {
  const data = await api("/api/private/overview");
  return text(data.devices.map(d => ({
    name:d.name, device_id:d.device_id, platform:d.platform,
    online:d.online, last_seen_ms:d.last_seen_utc_ms, last_app:d.current_app, battery_pct:d.battery_pct,
    is_idle:Boolean(d.is_idle), is_charging:Boolean(d.is_charging)
  })));
});

server.registerTool("presence_snapshot", {description: "只读查看当前活跃、空闲或睡眠推断、近期活动、健康和数据延迟", inputSchema: {}, annotations: READ_ONLY_ANNOTATIONS}, async () => {
  const nowMs = Date.now();
  const [overview, diagnostics, todayDay, yesterdayDay] = await Promise.all([
    api("/api/private/overview"), api("/v1/diagnostics"), fetchDay(nowMs),
    shanghaiIso(nowMs).slice(11,13) < "08" ? fetchDay(nowMs-86400000) : undefined
  ]);
  return text(buildPresenceSnapshot({nowMs, overview, todayDay, yesterdayDay, diagnostics}));
});

server.registerTool("recent_activity", {description: "按时间顺序查看最近的应用和网站域名，最多返回最后 40 条", inputSchema: {
  minutes:z.number().int().min(5).max(480).default(120), device_id:z.string().optional()
}, annotations: READ_ONLY_ANNOTATIONS}, async ({minutes = 120, device_id}) => {
  const nowMs = Date.now(), from = nowMs - minutes*60000;
  const requests = [fetchDay(nowMs,device_id)];
  if (shanghaiIso(from).slice(0,10) !== shanghaiIso(nowMs).slice(0,10))
    requests.push(fetchDay(from,device_id));
  return text(buildRecentActivity({nowMs, minutes, deviceId:device_id, days:await Promise.all(requests)}));
});

server.registerTool("activity_timeline", {description: "查询某天的活动时间线，可按设备筛选", inputSchema: {
  date: z.string().optional(), device_id: z.string().optional()
}, annotations: READ_ONLY_ANNOTATIONS}, async ({date,device_id}) => {
  const data = await api(`/api/private/day?date=${encodeURIComponent(date || "")}${device_id ? `&device_id=${encodeURIComponent(device_id)}` : ""}`);
  const rows = data.swimlanes.flatMap(l => l.segments).sort((a,b) => a.start_utc_ms-b.start_utc_ms);
  return text(rows.map(x => `${new Date(x.start_utc_ms).toISOString()}–${new Date(x.end_utc_ms).toISOString()} ${x.app_name} [${x.device_id}]`).join("\n") || "没有活动记录");
});

server.registerTool("activity_summary", {description: "汇总某天各应用使用时间", inputSchema: {date: z.string().optional()}, annotations: READ_ONLY_ANNOTATIONS}, async ({date}) => {
  const data = await api(`/api/private/overview?date=${encodeURIComponent(date || "")}`);
  return text(data.app_breakdown.map(x => `${x.app_name}: ${(x.duration_ms/3600000).toFixed(2)} 小时 (${x.pct}%)`).join("\n") || "没有应用统计");
});

server.registerTool("health_summary", {description: "查询某天的心率、步数、睡眠和健康数据新鲜度", inputSchema: {date: z.string().optional()}, annotations: READ_ONLY_ANNOTATIONS}, async ({date}) => {
  const data = await api(`/api/private/day?date=${encodeURIComponent(date || "")}`);
  const h = data.health;
  return text({date: data.date, steps: h.steps, heart_rate: {latest: h.hr_latest, average: h.hr_avg, min: h.hr_min, max: h.hr_max, latest_at: h.hr_latest_utc_ms ? new Date(h.hr_latest_utc_ms).toISOString() : null}, sleep: h.sleep, spo2: h.spo2_latest});
});

server.registerTool("browser_summary", {description: "按网站统计前台和有声时长，默认上海时区今天。自定义起止时间使用 Unix 毫秒，最多 31 天。", inputSchema: {
  date:z.string().date().optional(),device_id:z.string().optional(),
  from:z.number().int().nonnegative().optional(),to:z.number().int().positive().optional()
}, annotations: READ_ONLY_ANNOTATIONS}, async ({date,device_id,from,to}) => {
  if ((from === undefined) !== (to === undefined) || (date && from !== undefined))
    throw Error("请指定日期，或同时提供 from 和 to");
  const query = new URLSearchParams();
  for (const [key,value] of Object.entries({date,device_id,from,to}))
    if (value !== undefined) query.set(key,String(value));
  return text(await api("/v1/browser/summary?"+query));
});

server.registerTool("data_freshness", {description: "检查设备最后心跳、心率采样、活动及备份的延迟（分钟）", inputSchema: {}, annotations: READ_ONLY_ANNOTATIONS}, async () => {
  const d = await api("/v1/diagnostics");
  const age = ms => ms ? Math.round((d.generated_utc_ms-ms)/6000)/10 : null;
  return text({
    as_of_ms:d.generated_utc_ms,
    heartbeat_minutes:d.devices.filter(x=>x.platform!=="band").map(x=>({device_id:x.device_id,age:age(x.last_seen_utc_ms)})),
    heart_rate_minutes:age(d.health.latest_hr_ms), activity_minutes:age(d.latest_activity_ms),
    backup_minutes:age(d.backups.latest?.mtime_ms)
  });
});

server.registerTool("daily_review", {description: "按上海自然日汇总应用、网站、解锁次数、设备累计时间和去重活跃时间", inputSchema: {
  date:z.string().date().optional()
}, annotations: READ_ONLY_ANNOTATIONS}, async ({date}) => {
  const d = await api("/api/private/day"+(date ? "?date="+date : ""));
  const web = await api("/v1/browser/summary?date="+d.date);
  const start = Date.parse(d.date+"T00:00:00+08:00");
  const spans = d.swimlanes.flatMap(l=>l.segments).filter(x=>!x.is_idle)
    .sort((a,b)=>a.start_utc_ms-b.start_utc_ms);
  let until=start, active=0,total=0;
  for (const s of spans) {
    const a=Math.max(start,s.start_utc_ms), b=Math.min(start+86400000,s.end_utc_ms);
    total+=Math.max(0,b-a);
    active+=Math.max(0,b-Math.max(a,until));
    until=Math.max(until,b);
  }
  return text({date:d.date,device_total_ms:total,active_ms:active,duplicate_ms:total-active,
    unlocks:d.swimlanes.flatMap(l=>l.point_events).filter(p=>p.kind==="unlock").length,
    top_apps:d.app_breakdown,top_sites:web.sites.slice(0,12),steps:d.health.steps,sleep_minutes:d.health.sleep?.duration_min??null});
});


  return server;
}

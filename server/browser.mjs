import {createHash} from "node:crypto";
import {isIP} from "node:net";

export function ingestBrowser(sql, data) {
  const id = data.device_id;
  if (typeof id !== "string" || !id.trim() || id.length > 64 ||
      !Array.isArray(data.events) || data.events.length > 500) throw Error("invalid browser batch");
  const write = sql.prepare(`INSERT INTO events VALUES(?,?,'browser','browser_tab',?,?,?,?)
    ON CONFLICT(event_id) DO UPDATE SET end_utc_ms=excluded.end_utc_ms,
      payload_json=excluded.payload_json, received_utc_ms=excluded.received_utc_ms
    WHERE excluded.end_utc_ms > events.end_utc_ms
       OR (excluded.end_utc_ms = events.end_utc_ms AND excluded.payload_json != events.payload_json)`);
  let changed = 0;
  for (const event of data.events) {
    const {start_utc_ms:start,end_utc_ms:end,browser="chrome.exe"} = event;
    if (event.incognito || event.is_blacklisted || event.is_private || event.is_idle ||
        !["chrome.exe","msedge.exe","ego.exe"].includes(browser) ||
        !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
        start <= 0 || end <= start || end-start > 86400000 ||
        typeof event.domain !== "string") throw Error("invalid browser interval");
    const domain = event.domain.toLowerCase();
    if (!isIP(domain.slice(1,-1)) || !domain.startsWith("[") || !domain.endsWith("]")) {
      if (domain.length > 253 || !domain.split(".").every(label =>
        /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) throw Error("invalid domain");
    }
    const key = createHash("sha256").update(JSON.stringify(["browser",id,start])).digest("hex");
    const body = JSON.stringify({domain,browser,event_type:event.event_type || "browser_visit",
      media_playing:event.media_playing===true,
      title:typeof event.title==="string" ? event.title.slice(0,256) : ""});
    changed += write.run(key,id,start,end,body,Date.now()).changes;
  }
  return {ok:true,accepted:data.events.length,changed};
}

export function browserSegments(sql, from, to, deviceId) {
  const rows = sql.prepare(`SELECT device_id,start_utc_ms,end_utc_ms,payload_json
    FROM events WHERE source='browser' AND start_utc_ms>=? AND start_utc_ms<? AND end_utc_ms>?
    AND (? IS NULL OR device_id=?) ORDER BY device_id,start_utc_ms,received_utc_ms DESC`)
    .all(from-86400000,to,from,deviceId,deviceId);
  const segments = [];
  let last;
  for (const r of rows) {
    const {domain,browser,media_playing,title} = JSON.parse(r.payload_json);
    if (!domain) continue;
    const start = Math.max(from,r.start_utc_ms), end = Math.min(to,r.end_utc_ms);
    if (last && last.device_id===r.device_id && last.end_utc_ms>=start &&
        last.domain===domain && last.browser===browser && last.media_playing===media_playing && last.title===title) {
      last.end_utc_ms=Math.max(last.end_utc_ms,end);
    } else {
      if (last && last.device_id===r.device_id) last.end_utc_ms=Math.min(last.end_utc_ms,start);
      last={device_id:r.device_id,domain,browser,media_playing,title,start_utc_ms:start,end_utc_ms:end};
      segments.push(last);
    }
  }
  return segments.filter(s=>s.end_utc_ms>s.start_utc_ms);
}

export function summarizeSites(segments) {
  const totals = new Map();
  for (const s of segments) {
    const duration = s.end_utc_ms-s.start_utc_ms;
    if (duration<=0) continue;
    const row = totals.get(s.domain) ?? {domain:s.domain,duration_ms:0,audible_ms:0};
    row.duration_ms += duration;
    if (s.media_playing) row.audible_ms += duration;
    totals.set(s.domain,row);
  }
  return [...totals.values()].sort((a,b)=>b.duration_ms-a.duration_ms);
}

export function browserRange(sql, from, to, deviceId) {
  const segments = browserSegments(sql, from, to, deviceId);
  return {from,to,sites:summarizeSites(segments),segments};
}

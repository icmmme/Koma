import { createHash } from "node:crypto";
import { ingestActivity, ingestHeartbeat } from "./domain/ingest.ts";
import { ingestHealthPayload } from "./domain/health.ts";

// The event log follows accepted changes. Batch receipts separately acknowledge
// every accepted client ID, including retries and identical observations.
export function createIngest(sql, tz) {
  const changes = sql.prepare("SELECT total_changes() AS n");
  const receipt = sql.prepare("INSERT OR IGNORE INTO receipts(device_id,event_id,received_ms) VALUES(?,?,?)");
  const insert = sql.prepare(`INSERT OR IGNORE INTO events
    (event_id,device_id,source,event_type,start_utc_ms,end_utc_ms,payload_json,received_utc_ms)
    VALUES(?,?,?,?,?,?,?,?)`);

  function record(device, source, type, start, end, payload) {
    const raw = JSON.stringify(payload);
    const eventId = createHash("sha256").update(`${device}:${source}:${type}:${start ?? ""}:${raw}`).digest("hex");
    insert.run(eventId,device,source,type,start,end,raw,Date.now());
  }

  function ingest(path, data) {
    if (!data || typeof data !== "object" || Array.isArray(data)) throw Error("object required");
    if (path === "/api/health") {
      const before = changes.get().n;
      const result = ingestHealthPayload(sql,data,tz);
      if (changes.get().n !== before) record(data.device_id || "band-huawei-10", "health", "health", null, null, data);
      return {ok:true, ...result};
    }
    if (path === "/api/heartbeat") {
      if (data.point_events?.length > 64) throw Error("too many points");
      const before = changes.get().n;
      const result = ingestHeartbeat(sql,{...data,name:data.name || data.device_name},tz);
      if (changes.get().n !== before) {
        const stamp = result.last_seen_utc_ms;
        record(result.device_id, data.platform || "unknown", "heartbeat", stamp, stamp, data);
      }
      return result;
    }
    if (path === "/api/activity") {
      if (data.segments?.length > 500 || data.location_logs?.length > 200) throw Error("batch too large");
      const device = typeof data.device_id === "string" ? data.device_id.trim().slice(0,64) : "";
      return ingestActivity(sql, data, tz, Date.now(), (kind, item, start, end) => {
        let payload = item;
        if (kind === "activity") {
          if (item.is_blacklisted) {
            payload = {start_utc_ms:start, end_utc_ms:end, is_idle:!!item.is_idle, is_blacklisted:true, app_name:"私密活动", title:""};
          } else if ("plan_id" in item || "plan_name" in item) {
            const {plan_id, plan_name, ...activity} = item;
            payload = activity;
          }
        }
        record(device, data.platform || "unknown", kind, start, end, payload);
      });
    }
    if (!Array.isArray(data.events) || data.events.length > 500 ||
        typeof data.device_id !== "string" || !data.device_id.trim() || data.device_id.length > 64)
      throw Error("invalid batch");
    const ack = [];
    let duplicates = 0;
    const common = {device_id:data.device_id,platform:data.platform,device_name:data.device_name};
    for (const e of data.events) {
      const id = e.client_event_id;
      const type = e.type ?? e.event_type;
      if (typeof id !== "string" || !id || id.length > 160 ||
          !["heartbeat","activity","location","health"].includes(type)) throw Error("invalid event");
      if (receipt.run(data.device_id,id,Date.now()).changes) {
        const value = e.payload ?? e;
        if (type === "heartbeat") ingest("/api/heartbeat",{...value,...common});
        else if (type === "health") ingest("/api/health",value);
        else {
          const saved = ingest("/api/activity",{...common,
            ...(type === "location" ? {location_logs:[value]} : {segments:[value]})});
          if (saved.segments + saved.locations !== 1) throw Error("invalid item");
        }
      } else duplicates++;
      ack.push(id);
    }
    return {ok:true,accepted:ack.length-duplicates,duplicates,ack};
  }
  return ingest;
}

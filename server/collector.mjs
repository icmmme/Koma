import { DatabaseSync } from "node:sqlite";
import { createServer } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createKomaMcpServer } from "./mcp-tools.mjs";
import { ingestBrowser, browserRange } from "./browser.mjs";
import { readdirSync, statSync } from "node:fs";
import { timingSafeEqual, createHash, randomBytes } from "node:crypto";
import { ingestHeartbeat, ingestActivity } from "../cloud/src/ingest.ts";
import { ingestHealthPayload, readHealthCompat } from "../cloud/src/health.ts";
import { queryDay, queryOverview } from "../cloud/src/query.ts";
import { isValidDateIso, resolveDateIso } from "../cloud/src/tz.ts";
import schema from "../cloud/migrations/0001_init.sql";

const env = process.env;
const tz = "Asia/Shanghai";
const sql = new DatabaseSync(env.KOMA_DB_PATH);
sql.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;");
sql.exec(schema);
sql.exec(`CREATE TABLE IF NOT EXISTS receipts(
  device_id TEXT, event_id TEXT, received_ms INTEGER, PRIMARY KEY(device_id,event_id)
)`);
sql.exec(`CREATE TABLE IF NOT EXISTS events(
  event_id TEXT PRIMARY KEY, device_id TEXT NOT NULL, source TEXT NOT NULL,
  event_type TEXT NOT NULL, start_utc_ms INTEGER, end_utc_ms INTEGER,
  payload_json TEXT NOT NULL, received_utc_ms INTEGER NOT NULL
)`);
sql.exec("CREATE INDEX IF NOT EXISTS events_time_idx ON events(start_utc_ms, end_utc_ms)");

sql.exec("CREATE INDEX IF NOT EXISTS events_source_time ON events(source,start_utc_ms)");

// Adapt the existing query and ingest modules to a native SQLite connection.
const db = {
  prepare(query) {
    const statement = sql.prepare(query);
    function bind(...values) {
      const args = Object.fromEntries(values.map((v,i) => ["?" + (i+1), v]));
      const params = values.length ? [args] : [];
      return {
        first: () => statement.get(...params) ?? null,
        all: () => ({results: statement.all(...params)}),
        run: () => statement.run(...params),
      };
    }
    return {bind, ...bind()};
  },
  batch: statements => statements.map(s => s.run()),
};

// No overlapping transactions on this connection, even across async handlers.
let tail = Promise.resolve();
function transaction(fn) {
  const result = tail.then(async () => {
    sql.exec("BEGIN");
    try {
      const value = await fn();
      sql.exec("COMMIT");
      return value;
    } catch (e) {
      sql.exec("ROLLBACK");
      throw e;
    }
  });
  tail = result.catch(() => {});
  return result;
}

function authorized(req, token) {
  if (!token || token.length < 24) return false;
  const expected = Buffer.from("Bearer " + token);
  const supplied = Buffer.from(req.headers.authorization || "");
  return expected.length === supplied.length && timingSafeEqual(expected, supplied);
}

async function ingest(path, data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) throw Error("object required");
  if (path === "/api/health") {
    const result = {ok:true, ...await ingestHealthPayload(db,data,tz)};
    saveEvent(data.device_id || "band-huawei-10", "health", "health", null, null, data);
    return result;
  }
  if (path === "/api/heartbeat") {
    if (data.point_events?.length > 64) throw Error("too many points");
    const result = await ingestHeartbeat(db,{...data,name:data.name || data.device_name},tz);
    saveEvent(data.device_id, data.platform || "unknown", "heartbeat", Number(data.utc_ms) || Date.now(), Number(data.utc_ms) || Date.now(), data);
    return result;
  }
  if (path === "/api/activity") {
    if (data.segments?.length > 500 || data.location_logs?.length > 200) throw Error("batch too large");
    const result = await ingestActivity(db,data,tz);
    for (const segment of data.segments || []) saveEvent(data.device_id, data.platform || "unknown", "activity", segment.start_utc_ms, segment.end_utc_ms, segment);
    for (const location of data.location_logs || []) saveEvent(data.device_id, data.platform || "unknown", "location", location.utc_ms, location.utc_ms, location);
    return result;
  }
  if (!Array.isArray(data.events) || data.events.length > 500 ||
      typeof data.device_id !== "string" || !data.device_id.trim() || data.device_id.length > 64)
    throw Error("invalid batch");
  const ack = [];
  let duplicates = 0;
  for (const e of data.events) {
    const id = e.client_event_id;
    const type = e.type ?? e.event_type;
    if (typeof id !== "string" || !id || id.length > 160 ||
        !["heartbeat","activity","location","health"].includes(type)) throw Error("invalid event");
    if (sql.prepare("INSERT OR IGNORE INTO receipts VALUES(?,?,?)").run(data.device_id,id,Date.now()).changes) {
      const value = e.payload ?? e;
      const common = {device_id:data.device_id,platform:data.platform,device_name:data.device_name};
      if (type === "heartbeat") await ingest("/api/heartbeat",{...value,...common});
      else if (type === "health") await ingest("/api/health",value);
      else {
        const saved = await ingest("/api/activity",{...common,
          ...(type === "location" ? {location_logs:[value]} : {segments:[value]})});
        if (saved.segments + saved.locations !== 1) throw Error("invalid item");
      }
    } else duplicates++;
    ack.push(id);
  }
  return {ok:true,accepted:ack.length-duplicates,duplicates,ack};
}

function saveEvent(deviceId, source, type, start, end, payload) {
  if (!deviceId || !payload) return;
  const raw = JSON.stringify(payload);
  const eventId = createHash("sha256").update(`${deviceId}:${source}:${type}:${start ?? ""}:${raw}`).digest("hex");
  sql.prepare("INSERT OR IGNORE INTO events VALUES(?,?,?,?,?,?,?,?)").run(eventId,deviceId,source,type,start ?? null,end ?? null,raw,Date.now());
}

// Read-only web sessions are short-lived, process-local and never valid for ingestion.
const sessions = new Map();
const sessionLifetime = 12 * 3600;
const cookieName = "__Host-koma";
function sessionId(req) {
  if (req.headers["x-koma-web"] !== "1" || (req.headers["sec-fetch-site"] && req.headers["sec-fetch-site"] !== "same-origin")) return "";
  return req.headers.cookie?.split(/; */).find(x=>x.startsWith(cookieName+"="))?.slice(cookieName.length+1) || "";
}

async function localReadApi(pathWithQuery) {
  const url = new URL(pathWithQuery, "http://localhost");
  const path = url.pathname, q = url.searchParams;
  if (path === "/v1/diagnostics") {
    const devices = sql.prepare("SELECT device_id,name,platform,last_seen_utc_ms,status FROM devices ORDER BY platform,device_id").all();
    const health = sql.prepare("SELECT max(latest_ts_utc_ms) AS latest_hr_ms, count(*) AS hr_buckets FROM health_hr_buckets").get();
    const newestActivity = sql.prepare("SELECT max(end_utc_ms) AS latest_activity_ms FROM activity_segments").get();
    const backupDir = env.KOMA_BACKUP_DIR || "/var/lib/koma/backups";
    let backups = [];
    try { backups = readdirSync(backupDir).filter(x => x.endsWith(".db")).map(name => ({name, mtime_ms: statSync(`${backupDir}/${name}`).mtimeMs})).sort((a,b) => b.mtime_ms-a.mtime_ms); } catch {}
    const now = Date.now();
    return {ok:true,generated_utc_ms:now,devices,health:{...health,latest_hr_age_ms:health.latest_hr_ms ? now-health.latest_hr_ms : null},latest_activity_ms:newestActivity.latest_activity_ms,latest_activity_age_ms:newestActivity.latest_activity_ms ? now-newestActivity.latest_activity_ms : null,backups:{count:backups.length,latest:backups[0]||null}};
  }
  const date = q.get("date");
  if (date && !isValidDateIso(date)) throw Error("Invalid date");
  const day = resolveDateIso(date,tz), midnight = Date.parse(day+"T00:00:00+08:00");
  const deviceId = q.get("device_id") || null;
  return await transaction(async () => {
    if (path === "/v1/browser/summary") {
      const from = Number(q.get("from") ?? midnight), to = Number(q.get("to") ?? midnight+86400000);
      if (![from,to].every(Number.isSafeInteger) || from<0 || to<=from || to-from>31*86400000) throw Error("invalid range");
      const {segments,...summary} = browserRange(sql,from,to,deviceId); return summary;
    }
    if (path === "/api/private/day") { const result = await queryDay(db,day,deviceId,"private",tz); result.browser_segments = browserRange(sql,midnight,midnight+86400000,deviceId).segments; return result; }
    if (path === "/api/private/overview") return queryOverview(db,day,"private",tz);
    return null;
  });
}

async function handle(req,res) {
  const url = new URL(req.url,"http://localhost");
  const path = url.pathname;
  const q = url.searchParams;
  function send(status, value) {
    res.writeHead(status,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store",
      "Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"Content-Type,Authorization",
      "Access-Control-Allow-Methods":"GET,POST,OPTIONS"});
    res.end(JSON.stringify(value));
  }
  if (path === "/mcp") {
    if (req.method === "OPTIONS") {
      res.writeHead(204,{"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"Mcp-Session-Id,Mcp-Protocol-Version,Authorization,Content-Type","Access-Control-Allow-Methods":"GET,POST,DELETE,OPTIONS","Access-Control-Expose-Headers":"Mcp-Session-Id,Mcp-Protocol-Version"});
      return res.end();
    }
    if (!authorized(req,env.KOMA_READ_TOKEN)) return send(401,{error:"Unauthorized"});
    if (req.method === "GET" || req.method === "DELETE") return send(405,{error:"Method Not Allowed"});
    if (req.method !== "POST") return send(405,{error:"Method Not Allowed"});
    const parts=[]; let size=0;
    for await (const chunk of req) { size += chunk.length; if (size > 262144) return send(413,{error:"Too large"}); parts.push(chunk); }
    let body; try { body = JSON.parse(Buffer.concat(parts).toString("utf8")); } catch { return send(400,{error:"Invalid JSON"}); }
    const transport = new StreamableHTTPServerTransport({sessionIdGenerator: undefined, enableJsonResponse:true});
    const mcpServer = createKomaMcpServer(localReadApi);
    const close = () => { try { transport.close(); } catch {} try { mcpServer.close(); } catch {} };
    res.on("close",close);
    try { await mcpServer.connect(transport); await transport.handleRequest(req,res,body); }
    finally { close(); }
    return;
  }
  if (req.method === "OPTIONS") return send(204,null);
  if (path === "/healthz") return send(200,{ok:true,service:"koma-collector"});
  if (path === "/api/public/geo") return send(200,{timezone:tz,label:"Asia / Shanghai"});
  const session = sessionId(req);
  if (path === "/v1/web/session" && req.method === "POST") {
    if (req.headers["x-koma-web"] !== "1" || (req.headers["sec-fetch-site"] && req.headers["sec-fetch-site"] !== "same-origin"))
      return send(403,{error:"Same-origin only"});
    const signOut = q.get("logout")==="1";
    if (!signOut && !authorized(req,env.KOMA_READ_TOKEN)) return send(401,{error:"Read key required"});
    sessions.delete(session);
    for (const [id,until] of sessions) if (until<=Date.now()) sessions.delete(id);
    if (sessions.size>=64 && !signOut) return send(429,{error:"Too many sessions"});
    const id = signOut ? "" : randomBytes(32).toString("base64url");
    if (id) sessions.set(id,Date.now()+sessionLifetime*1000);
    res.setHeader("Set-Cookie",cookieName+"="+id+"; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age="+(id ? sessionLifetime : 0));
    return send(200,{ok:true});
  }
  const webRead = req.method==="GET" && ["/v1/diagnostics","/api/private/overview","/api/private/day"].includes(path)
    && (sessions.get(session) ?? 0)>Date.now();
  const write = req.method === "POST";
  const publicView = path === "/api/public/day" || path === "/api/public/overview";
  const admin = authorized(req,env.KOMA_INGEST_TOKEN);
  if (req.method === "GET" && path === "/v1/diagnostics") {
    if (!webRead && !admin && !authorized(req,env.KOMA_READ_TOKEN)) return send(401,{error:"Unauthorized"});
    const devices = sql.prepare("SELECT device_id,name,platform,last_seen_utc_ms,status FROM devices ORDER BY platform,device_id").all();
    const health = sql.prepare("SELECT max(latest_ts_utc_ms) AS latest_hr_ms, count(*) AS hr_buckets FROM health_hr_buckets").get();
    const newestActivity = sql.prepare("SELECT max(end_utc_ms) AS latest_activity_ms FROM activity_segments").get();
    const backupDir = env.KOMA_BACKUP_DIR || "/var/lib/koma/backups";
    let backups = [];
    try { backups = readdirSync(backupDir).filter(x => x.endsWith(".db")).map(name => ({name, mtime_ms: statSync(`${backupDir}/${name}`).mtimeMs})).sort((a,b) => b.mtime_ms-a.mtime_ms); } catch {}
    const now = Date.now();
    return send(200,{ok:true,generated_utc_ms:now,devices,health:{...health,latest_hr_age_ms:health.latest_hr_ms ? now-health.latest_hr_ms : null},latest_activity_ms:newestActivity.latest_activity_ms,latest_activity_age_ms:newestActivity.latest_activity_ms ? now-newestActivity.latest_activity_ms : null,backups:{count:backups.length,latest:backups[0]||null}});
  }
  if (write) {
    if (!admin && !(path === "/api/health" && authorized(req,env.KOMA_BAND_TOKEN)) &&
        !(["/api/heartbeat","/api/activity"].includes(path) && authorized(req,env.KOMA_PHONE_TOKEN)))
      return send(401,{error:"Unauthorized"});
    if (!["/api/heartbeat","/api/activity","/api/health","/v1/events/batch","/v1/browser/events"].includes(path))
      return send(404,{error:"Not Found"});
    const parts = [];
    let size = 0;
    for await (const chunk of req) {
      if ((size += chunk.length) > 2097152) return send(413,{error:"Too large"});
      parts.push(chunk);
    }
    const data = JSON.parse(Buffer.concat(parts).toString());
    if (path === "/v1/browser/events") {
      return send(200,await transaction(() => ingestBrowser(sql,data)));
    }
    if (!admin && path !== "/api/health" && data.platform !== "android") return send(403,{error:"Wrong platform"});
    return send(200,await transaction(() => ingest(path,data)));
  }
  if (req.method !== "GET") return send(405,{error:"Method"});
  if (!webRead && !admin && !authorized(req,env.KOMA_READ_TOKEN) && !(publicView && env.KOMA_PUBLIC === "1"))
    return send(401,{error:"Unauthorized"});
  const date = q.get("date");
  if (date && !isValidDateIso(date)) return send(400,{error:"Invalid date"});
  const day = resolveDateIso(date,tz);
  const mode = publicView ? "public" : "private";
  const result = await transaction(async () => {
    const midnight = Date.parse(day+"T00:00:00+08:00");
    const deviceId = q.get("device_id") || null;
    if (path === "/v1/events" || path === "/v1/browser/summary") {
      const sites = path === "/v1/browser/summary";
      const from = Number(q.get("from") ?? (sites || date ? midnight : 0));
      const to = Number(q.get("to") ?? (sites || date ? midnight+86400000 : Date.now()));
      const limit = Number(q.get("limit") ?? 1000);
      if (![from,to,limit].every(Number.isSafeInteger) || from<0 || to<=from ||
          limit<1 || limit>10000 || (sites && to-from>31*86400000)) throw Error("invalid range");
      if (sites) {
        const {segments,...summary} = browserRange(sql,from,to,deviceId);
        return summary;
      }
      const args = [to,from,from];
      let query = `SELECT * FROM events WHERE COALESCE(start_utc_ms,received_utc_ms) < ?
        AND (CASE WHEN end_utc_ms > start_utc_ms THEN end_utc_ms > ?
                  ELSE COALESCE(start_utc_ms,received_utc_ms) >= ? END)`;
      for (const key of ["source","device_id","event_type"]) {
        if (q.get(key)) {query += " AND "+key+"=?"; args.push(q.get(key));}
      }
      query += " ORDER BY COALESCE(start_utc_ms,received_utc_ms),event_id LIMIT ?";
      return {events:sql.prepare(query).all(...args,limit)};
    }
    if (path === "/api/health") return readHealthCompat(db,Number(q.get("days")) || 7,q.get("type") || "all",tz);
    if (path === "/api/"+mode+"/day") {
      const result = await queryDay(db,day,deviceId,mode,tz);
      if (mode==="private") result.browser_segments = browserRange(sql,midnight,midnight+86400000,deviceId).segments;
      return result;
    }
    if (path === "/api/"+mode+"/overview") return queryOverview(db,day,mode,tz);
    if (["/v1/devices","/api/devices/current"].includes(path))
      return {devices:sql.prepare("SELECT * FROM devices").all()};
    if (path === "/v1/timeline") return {segments:sql.prepare(
      "SELECT * FROM activity_segments WHERE end_utc_ms>? AND start_utc_ms<? ORDER BY start_utc_ms LIMIT 10000"
    ).all(Number(q.get("from")),Number(q.get("to") || Date.now()))};
    return null;
  });
  send(result ? 200 : 404,result ?? {error:"Not Found"});
}

if (process.argv[2] === "replay") {
  const old = new DatabaseSync(process.argv[3],{readOnly:true});
  const rows = old.prepare("SELECT payload_json FROM health_payloads ORDER BY received_utc_ms").all();
  await transaction(async () => {
    for (const row of rows) {
      const body = JSON.parse(row.payload_json);
      body.hr_bucket_snapshot = true;
      await ingest("/api/health",body);
    }
  });
  console.log("Replayed", rows.length);
  old.close();
  sql.close();
} else {
  if (!(env.KOMA_INGEST_TOKEN?.length >= 24)) throw Error("Missing Collector credentials");
  createServer((req,res) => handle(req,res).catch(error => {
    console.error("request failed",error.code ?? error.name);
    if (!res.headersSent) res.writeHead(error.code === "ERR_SQLITE_ERROR" ? 503 : 400);
    res.end('{"error":"Request failed"}');
  })).listen(Number(env.KOMA_PORT || 4823),"127.0.0.1");
}

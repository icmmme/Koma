import { openDatabase, transaction } from "./database.mjs";
import { createIngest } from "./events.mjs";
import { pruneEvents, replayHealth } from "./maintenance.mjs";
import { createServer } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createKomaMcpServer } from "./mcp-tools.mjs";
import { ingestBrowser } from "./browser.mjs";
import { timingSafeEqual } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { sameOriginWeb, webSessions } from "./web-sessions.mjs";
import { monitorRoute } from "./domain/monitor.ts";
import { DEFAULT_TIMEZONE as tz, isValidDateIso, resolveDateIso } from "./domain/tz.ts";
import { dayHours } from "../shared/activity.mjs";
import { createReadApi } from "./read-api.mjs";

const env = process.env;
const [command, arg, flag, ...extra] = process.argv.slice(2);
if (command === "replay" && arg && flag === undefined) {
  console.log("Replayed", replayHealth(env.KOMA_DB_PATH, arg, tz));
  process.exit(0);
}
if (command === "prune-events" && arg && (flag === undefined || flag === "--apply") && !extra.length) {
  console.log(JSON.stringify(pruneEvents(env.KOMA_DB_PATH, arg, flag === "--apply")));
  process.exit(0);
}
if (command) throw Error("Usage: collector.mjs [replay SOURCE | prune-events DAYS [--apply]]");
if (!(env.KOMA_INGEST_TOKEN?.length >= 24)) throw Error("Missing Collector credentials");
const sql = openDatabase(env.KOMA_DB_PATH);
const ingest = createIngest(sql, tz);

function authorized(req, token) {
  if (!token || token.length < 24) return false;
  const expected = Buffer.from("Bearer " + token);
  const supplied = Buffer.from(req.headers.authorization || "");
  return expected.length === supplied.length && timingSafeEqual(expected, supplied);
}

const sessionPath = env.KOMA_DB_PATH === ":memory:" ? ":memory:" : env.KOMA_DB_PATH + ".sessions";
const sessions = webSessions(new DatabaseSync(sessionPath), env.KOMA_READ_TOKEN);

const readApi = createReadApi({
  sql,
  tz,
  backupDir: env.KOMA_BACKUP_DIR || "/var/lib/koma/backups",
});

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
    const mcpServer = createKomaMcpServer(readApi.privateRead);
    const close = () => { try { transport.close(); } catch {} try { mcpServer.close(); } catch {} };
    res.on("close",close);
    try { await mcpServer.connect(transport); await transport.handleRequest(req,res,body); }
    finally { close(); }
    return;
  }
  if (req.method === "OPTIONS") return send(204,null);
  if (path === "/healthz") return send(200,{ok:true,service:"koma-collector"});
  if (path === "/api/public/geo") return send(200,{timezone:tz,label:"Asia / Shanghai"});
  if (path === "/v1/web/session" && req.method === "POST") {
    if (!sameOriginWeb(req)) return send(403,{error:"Same-origin only"});
    if (q.get("logout") === "1") {
      sessions.logout(req, res);
    } else {
      if (!authorized(req, env.KOMA_READ_TOKEN)) return send(401,{error:"Read key required"});
      if (!sessions.login(req, res, q.get("trusted") === "1")) return send(429,{error:"Too many sessions"});
    }
    return send(200,{ok:true});
  }
  const route = monitorRoute(path);
  const webRead = req.method==="GET" && (path === "/v1/diagnostics" || route?.mode === "private")
    && sessions.allowRead(req, res);
  const write = req.method === "POST";
  const admin = authorized(req,env.KOMA_INGEST_TOKEN);
  if (req.method === "GET" && path === "/v1/diagnostics") {
    if (!webRead && !admin && !authorized(req,env.KOMA_READ_TOKEN)) return send(401,{error:"Unauthorized"});
    return send(200,transaction(sql, readApi.diagnostics));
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
      return send(200,transaction(sql, () => ingestBrowser(sql,data)));
    }
    if (!admin && path !== "/api/health" && data.platform !== "android") return send(403,{error:"Wrong platform"});
    return send(200,transaction(sql, () => ingest(path,data)));
  }
  if (req.method !== "GET") return send(405,{error:"Method"});
  if (!webRead && !admin && !authorized(req,env.KOMA_READ_TOKEN) && !(route?.mode === "public" && env.KOMA_PUBLIC === "1"))
    return send(401,{error:"Unauthorized"});
  const date = q.get("date");
  if (date && !isValidDateIso(date)) return send(400,{error:"Invalid date"});
  const day = resolveDateIso(date,tz);
  const result = transaction(sql, () => {
    const deviceId = q.get("device_id") || null;
    if (route) return readApi.monitor(route, day, deviceId);
    if (path === "/v1/events" || path === "/v1/browser/summary") {
      const hours = dayHours(day,tz);
      const sites = path === "/v1/browser/summary";
      const from = Number(q.get("from") ?? (sites || date ? hours[0] : 0));
      const to = Number(q.get("to") ?? (sites || date ? hours[24] : Date.now()));
      const limit = Number(q.get("limit") ?? 1000);
      if (![from,to,limit].every(Number.isSafeInteger) || from<0 || to<=from ||
          limit<1 || limit>10000 || (sites && to-from>31*86400000)) throw Error("invalid range");
      if (sites) return readApi.browserSummary(from, to, deviceId);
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
    if (path === "/api/health") return readApi.health(Number(q.get("days")) || 7, q.get("type") || "all");
    if (["/v1/devices","/api/devices/current"].includes(path))
      return {devices:sql.prepare("SELECT * FROM devices").all()};
    if (path === "/v1/timeline") return {segments:sql.prepare(
      `SELECT device_id,start_utc_ms,end_utc_ms,date_iso,app_name,title,category,is_idle,is_blacklisted,updated_utc_ms
       FROM activity_segments WHERE end_utc_ms>? AND start_utc_ms<? ORDER BY start_utc_ms LIMIT 10000`
    ).all(Number(q.get("from")),Number(q.get("to") || Date.now()))};
    return null;
  });
  send(result ? 200 : 404,result ?? {error:"Not Found"});
}

createServer((req,res) => handle(req,res).catch(error => {
  console.error("request failed",error.code ?? error.name);
  if (!res.headersSent) res.writeHead(error.code === "ERR_SQLITE_ERROR" ? 503 : 400);
  res.end('{"error":"Request failed"}');
})).listen(Number(env.KOMA_PORT || 4823),"127.0.0.1");

import { verifyBearer } from "./auth";
import type { WorkerEnv } from "./env";
import { ingestHealthPayload, readHealthCompat } from "./health";
import { ingestActivity, ingestHeartbeat } from "./ingest";
import { queryDay, queryOverview } from "./query";
import { DEFAULT_TIMEZONE, isValidDateIso, resolveDateIso } from "./tz";

function buildCorsHeaders(request: Request, env: WorkerEnv): Headers {
  const headers = new Headers();
  const allowed = (env.ALLOWED_ORIGINS || "*").trim();
  const origin = request.headers.get("Origin");
  if (allowed === "*") {
    headers.set("Access-Control-Allow-Origin", "*");
  } else if (origin) {
    const list = allowed
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (list.includes(origin)) {
      headers.set("Access-Control-Allow-Origin", origin);
      headers.set("Vary", "Origin");
    }
  }
  headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
  headers.set("Access-Control-Max-Age", "86400");
  return headers;
}

function jsonResponse(
  request: Request,
  env: WorkerEnv,
  payload: unknown,
  status = 200
): Response {
  const headers = buildCorsHeaders(request, env);
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  return new Response(JSON.stringify(payload), { status, headers });
}

async function verifyPrivateRead(request: Request, env: WorkerEnv): Promise<boolean> {
  return (
    (await verifyBearer(request, env.PRIVATE_VIEW_TOKEN)) ||
    (await verifyBearer(request, env.INGEST_TOKEN))
  );
}

export default {
  async fetch(request: Request, env: WorkerEnv, _ctx: ExecutionContext): Promise<Response> {
    const startedAt = Date.now();
    const url = new URL(request.url);
    const path = url.pathname;
    const tz = env.DEFAULT_TZ || DEFAULT_TIMEZONE;

    const respond = (payload: unknown, status = 200) => {
      console.log(
        JSON.stringify({
          service: "koma-monitor-api",
          method: request.method,
          path,
          status,
          duration_ms: Date.now() - startedAt,
        })
      );
      return jsonResponse(request, env, payload, status);
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: buildCorsHeaders(request, env) });
    }

    try {
      if (request.method === "GET" && (path === "/healthz" || path === "/health" || path === "/")) {
        return respond({ ok: true, service: "koma-monitor-api", tz });
      }

      // Ingestion endpoints (Bearer INGEST_TOKEN)
      if (request.method === "POST" && path === "/api/health") {
        if (!(await verifyBearer(request, env.INGEST_TOKEN))) {
          return respond({ error: "Unauthorized" }, 401);
        }
        const body = await request.json();
        const result = await ingestHealthPayload(env.DB, body, tz);
        return respond({ ok: true, date: result.date, updated_dates: result.updated_dates });
      }

      if (request.method === "POST" && path === "/api/heartbeat") {
        if (!(await verifyBearer(request, env.INGEST_TOKEN))) {
          return respond({ error: "Unauthorized" }, 401);
        }
        const body = await request.json();
        const result = await ingestHeartbeat(env.DB, body, tz);
        return respond(result);
      }

      if (request.method === "POST" && path === "/api/activity") {
        if (!(await verifyBearer(request, env.INGEST_TOKEN))) {
          return respond({ error: "Unauthorized" }, 401);
        }
        const body = await request.json();
        const result = await ingestActivity(env.DB, body, tz);
        return respond(result);
      }

      // Compatibility read endpoint for health-mcp clients (Bearer PRIVATE_VIEW_TOKEN or INGEST_TOKEN)
      if (request.method === "GET" && path === "/api/health") {
        if (!(await verifyPrivateRead(request, env))) {
          return respond({ error: "Unauthorized" }, 401);
        }
        const days = Number.parseInt(url.searchParams.get("days") ?? "7", 10) || 7;
        const type = url.searchParams.get("type") ?? "all";
        const records = await readHealthCompat(env.DB, days, type, tz);
        return respond(records);
      }

      // Public read-only redacted endpoints
      if (request.method === "GET" && path === "/api/public/geo") {
        const cf = (
          request as Request & {
            cf?: { city?: string; region?: string; country?: string; timezone?: string };
          }
        ).cf;
        const zone = (cf?.timezone || tz || "Asia/Shanghai").trim();
        const area = zone.split("/")[0]?.replaceAll("_", " ") || "Asia";
        const city = (cf?.city || zone.split("/")[1] || cf?.region || cf?.country || "Shanghai")
          .trim()
          .replaceAll("_", " ");
        return respond({
          area,
          city,
          country: cf?.country ?? null,
          timezone: zone,
          label: `${area} / ${city}`,
        });
      }

      if (request.method === "GET" && path === "/api/public/overview") {
        const rawDate = url.searchParams.get("date");
        if (rawDate && !isValidDateIso(rawDate)) {
          return respond({ error: "date must be YYYY-MM-DD" }, 400);
        }
        const dateIso = resolveDateIso(rawDate, tz);
        return respond(await queryOverview(env.DB, dateIso, "public", tz));
      }

      if (request.method === "GET" && path === "/api/public/day") {
        const rawDate = url.searchParams.get("date");
        if (rawDate && !isValidDateIso(rawDate)) {
          return respond({ error: "date must be YYYY-MM-DD" }, 400);
        }
        const dateIso = resolveDateIso(rawDate, tz);
        const deviceId = url.searchParams.get("device_id")?.trim() || null;
        return respond(await queryDay(env.DB, dateIso, deviceId, "public", tz));
      }

      // Private full-detail endpoints (Bearer PRIVATE_VIEW_TOKEN or INGEST_TOKEN)
      if (request.method === "GET" && path === "/api/private/overview") {
        if (!(await verifyPrivateRead(request, env))) {
          return respond({ error: "Unauthorized" }, 401);
        }
        const rawDate = url.searchParams.get("date");
        if (rawDate && !isValidDateIso(rawDate)) {
          return respond({ error: "date must be YYYY-MM-DD" }, 400);
        }
        const dateIso = resolveDateIso(rawDate, tz);
        return respond(await queryOverview(env.DB, dateIso, "private", tz));
      }

      if (request.method === "GET" && path === "/api/private/day") {
        if (!(await verifyPrivateRead(request, env))) {
          return respond({ error: "Unauthorized" }, 401);
        }
        const rawDate = url.searchParams.get("date");
        if (rawDate && !isValidDateIso(rawDate)) {
          return respond({ error: "date must be YYYY-MM-DD" }, 400);
        }
        const dateIso = resolveDateIso(rawDate, tz);
        const deviceId = url.searchParams.get("device_id")?.trim() || null;
        return respond(await queryDay(env.DB, dateIso, deviceId, "private", tz));
      }

      return respond({ error: "Not Found" }, 404);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Bad Request";
      return respond({ error: message }, 400);
    }
  },
} satisfies ExportedHandler<WorkerEnv>;

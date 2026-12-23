import { createServer, request } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

// Serve the hosted build and Collector from one origin so Chromium uses the real session cookie.
export function hostedSite(base) {
  return createServer(async (req, res) => {
    if (req.url.startsWith("/api/") || req.url.startsWith("/v1/")) {
      const proxy = request(base + req.url, { method: req.method, headers: req.headers }, response => {
        res.writeHead(response.statusCode, response.headers);
        response.pipe(res);
      });
      proxy.on("error", () => { res.writeHead(502); res.end(); });
      req.pipe(proxy);
      return;
    }
    const path = req.url === "/" ? "/index.html" : req.url;
    if (!/^\/(assets\/)?[\w.-]+$/.test(path)) { res.writeHead(404); res.end(); return; }
    try {
      const body = await readFile(resolve("web/dist-web", path.slice(1)));
      res.setHeader("Content-Type", path.endsWith("js") ? "text/javascript" : path.endsWith("css") ? "text/css" : path.endsWith("svg") ? "image/svg+xml" : "text/html");
      res.end(body);
    } catch (err) {
      res.writeHead(err.code === "ENOENT" ? 404 : 500);
      res.end();
    }
  });
}

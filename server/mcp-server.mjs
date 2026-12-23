import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { readFileSync } from "node:fs";
import { createKomaMcpServer } from "./mcp-tools.mjs";

const base = (process.env.KOMA_API_URL || "https://koma.3652424.xyz:8443").replace(/\/$/, "");
const token = process.env.KOMA_READ_TOKEN ||
  (process.env.KOMA_READ_TOKEN_FILE ? readFileSync(process.env.KOMA_READ_TOKEN_FILE,"utf8").trim() : "");
if (!token) throw Error("Configure KOMA_READ_TOKEN or KOMA_READ_TOKEN_FILE");
const baseUrl = new URL(base);
if (baseUrl.protocol !== "https:" && !["localhost","127.0.0.1"].includes(baseUrl.hostname))
  throw Error("Remote Collector requires HTTPS");
async function api(path) {
  const response = await fetch(base + path, {redirect:"error",signal:AbortSignal.timeout(15000),headers: {Authorization: `Bearer ${token}`, accept: "application/json"}});
  if ((response.status === 404 || response.status === 405) && path.startsWith("/api/private/journal")) {
    return api(path.replace("/api/private/journal", "/api/private/day"));
  }
  if (!response.ok) throw new Error(`${path} HTTP ${response.status}`);
  return response.json();
}
const server = createKomaMcpServer(api);
await server.connect(new StdioServerTransport());

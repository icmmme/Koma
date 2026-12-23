// Run from the workspace root with Playwright Chromium and a desktop test binary.
import { createRequire } from "node:module";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { hostedSite } from "./web-fixture.mjs";
import { once } from "node:events";
import { setTimeout as pause } from "node:timers/promises";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const { chromium } = createRequire(import.meta.url)("playwright");
const temp = await mkdtemp(join(tmpdir(),"koma-test-"));
const key = randomUUID();
const readKey = randomUUID();
const ready = join(temp,"ready");
const fixture=createServer((req,res)=>{
  res.setHeader("Content-Type","text/html");
  res.end("<title>"+(req.url.startsWith("/second")?"Second":"First")+"</title>");
});
fixture.listen(0,"127.0.0.1");
await once(fixture,"listening");
const origin = "http://127.0.0.1:"+fixture.address().port;
const port = 29857;
const base = "http://127.0.0.1:"+port;
const site=hostedSite(base);
site.listen(0,"127.0.0.1");
await once(site,"listening");
const collector=spawn(process.execPath,["server/dist/collector.mjs"],{
  env:{...process.env,KOMA_PORT:String(port),KOMA_INGEST_TOKEN:key,KOMA_READ_TOKEN:readKey,KOMA_DB_PATH:join(temp,"test.db")},stdio:"inherit"
});
const rust=spawn(process.argv[2],["--ignored","browser_integration"],{
  env:{...process.env,KOMA_TEST_KEY:key,KOMA_TEST_READY:ready,KOMA_TEST_PORT:String(port)},stdio:"inherit"
});
const done=once(rust,"exit");
const client=new Client({name:"browser-check",version:"1"});
let ctx;
try {
  const ext=resolve("browser-ext");
  ctx=await chromium.launchPersistentContext(join(temp,"profile"),{headless:true,channel:"chromium",
    args:["--disable-extensions-except="+ext,"--load-extension="+ext]});
  const worker=ctx.serviceWorkers()[0] ?? await ctx.waitForEvent("serviceworker",{timeout:8000});
  const bridgePort=Number(await readFile(ready,"utf8"));
  await worker.evaluate(config=>chrome.storage.local.set(config),{port:bridgePort,token:key,sync:true});
  const page=ctx.pages()[0];
  await page.goto(origin+"/private?secret=1");
  await page.bringToFront();
  await pause(400);
  await page.goto(origin+"/second");
  const [code]=await done;
  assert.equal(code,0);
  await client.connect(new StdioClientTransport({command:process.execPath,args:["server/mcp-server.mjs"],
    env:{KOMA_API_URL:base,KOMA_READ_TOKEN:readKey}}));
  const summary=await client.callTool({name:"browser_summary",arguments:{}});
  const data=JSON.parse(summary.content[0].text);
  assert.equal(data.sites[0].domain,"127.0.0.1");
  assert.ok(data.sites[0].duration_ms>0);
  const day=await (await fetch(base+"/api/private/day",{headers:{Authorization:"Bearer "+readKey}})).json();
  assert.ok(day.browser_segments.length>0);
  assert.ok(!JSON.stringify(day.browser_segments).includes("secret"));
  // Exercise the built Web journal against the private, disposable Collector.
  await page.goto("http://127.0.0.1:"+site.address().port+"/#timeline");
  page.setDefaultTimeout(5000);
  await page.locator('input[name="key"]').fill(readKey);
  await page.getByRole("button",{name:"进入 Koma"}).click();
  await page.locator(".journal-sites").waitFor().catch(async error=>{
    console.error((await page.locator("body").innerText()).slice(0,330));
    throw error;
  });
  assert.ok((await page.locator(".journal-sites").innerText()).includes("127.0.0.1"));
  console.log("Private website ranking rendered");
  console.log("Chromium extension → Rust bridge → SQLite → MCP OK",data.sites);
} finally {
  await client.close();
  await ctx?.close();
  collector.kill();
  rust.kill();
  fixture.close();
  site.close();
}

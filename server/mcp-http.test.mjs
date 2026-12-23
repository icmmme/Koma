import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {randomBytes} from "node:crypto";
import {spawn} from "node:child_process";
import {setTimeout as delay} from "node:timers/promises";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StreamableHTTPClientTransport} from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const token = () => randomBytes(24).toString("base64url");
async function waitReady(url, child) {
  for (let i=0;i<80;i++) { if (child.exitCode !== null) throw Error(`collector exited ${child.exitCode}`); try { const r=await fetch(url+"/healthz"); if (r.ok) return; } catch {} await delay(50); }
  throw Error("collector did not start");
}

test("Streamable HTTP MCP endpoint", async t => {
  const dir = await mkdtemp(join(tmpdir(),"koma-mcp-"));
  const port = 18000 + Math.floor(Math.random()*1000), read=token(), ingest=token();
  const child = spawn(process.execPath,[join(import.meta.dirname,"dist/collector.mjs")],{env:{...process.env,KOMA_DB_PATH:join(dir,"collector.db"),KOMA_PORT:String(port),KOMA_READ_TOKEN:read,KOMA_INGEST_TOKEN:ingest},stdio:["ignore","ignore","pipe"]});
  try {
    const base=`http://127.0.0.1:${port}`; await waitReady(base,child);
    for (const authorization of [undefined,"Bearer wrong",`Bearer ${ingest}`]) {
      const r=await fetch(base+"/mcp",{method:"POST",headers:authorization?{Authorization:authorization,"Content-Type":"application/json"}:{"Content-Type":"application/json"},body:"{}"});
      assert.equal(r.status,401);
    }
    assert.equal((await fetch(base+"/mcp",{headers:{Authorization:`Bearer ${read}`}})).status,405);
    const client = new Client({name:"mcp-http-test",version:"1"});
    await client.connect(new StreamableHTTPClientTransport(new URL(base+"/mcp"),{requestInit:{headers:{Authorization:`Bearer ${read}`}}}));
    const {tools}=await client.listTools(); assert.equal(tools.length,9);
    for (const tool of tools) { assert.equal(tool.annotations?.readOnlyHint,true); assert.equal(tool.annotations?.destructiveHint,false); }
    for (const name of ["device_status","presence_snapshot","recent_activity","daily_review","data_freshness"]) {
      const result=await client.callTool({name,arguments:{}}); assert.equal(result.isError,undefined);
      const text=result.content.find(x=>x.type==="text")?.text; assert.doesNotThrow(()=>JSON.parse(text));
      assert.doesNotMatch(text,/"(?:title|lat|lng|url)"\s*:/i);
    }
    const date="2026-12-07", midnight=Date.parse(date+"T00:00:00+08:00"), min=60000;
    const segment=(start,end,app_name,flags)=>({start_utc_ms:midnight+start*min,end_utc_ms:midnight+end*min,app_name,...flags});
    for (const [device_id,segments] of [
      ["pc",[segment(-10,45,"Weixin.exe"),segment(45,60,"idle",{is_idle:true})]],
      ["phone",[segment(30,60,"com.tencent.mm"),segment(60,65,"hidden",{is_blacklisted:true})]],
    ]) {
      const response = await fetch(base+"/api/activity",{method:"POST",headers:{Authorization:`Bearer ${ingest}`,"Content-Type":"application/json"},body:JSON.stringify({device_id,segments})});
      assert.equal(response.status,200);
    }
    const get = async name => (await client.callTool({name,arguments:{date}})).content[0].text;
    const visits = await fetch(base+"/v1/browser/events",{method:"POST",headers:{Authorization:`Bearer ${ingest}`},
      body:JSON.stringify({device_id:"pc",events:[{domain:"example.org",start_utc_ms:midnight-min,end_utc_ms:midnight+min,media_playing:true}]})});
    assert.equal(visits.status,200);
    const review = JSON.parse(await get("daily_review"));
    assert.deepEqual([review.device_total_ms,review.active_ms,review.duplicate_ms],[80*min,65*min,15*min]);
    assert.deepEqual(review.hourly_active_ms.slice(0,2),[60*min,5*min]);
    assert.deepEqual(review.top_sites,[{domain:"example.org",duration_ms:min,audible_ms:min}]);
    assert.deepEqual(review.top_apps,[{app_name:"微信",duration_ms:75*min,pct:94},{app_name:"私密活动",duration_ms:5*min,pct:6}]);
    const summary = await get("activity_summary");
    assert.match(summary,/微信: 1\.25 小时/);
    assert.doesNotMatch(summary,/hidden|idle|Weixin|com\.tencent/);
    await client.close();
  } finally {
    if (child.exitCode === null) {
      await new Promise(resolve => { child.once("exit", resolve); child.kill(); });
    }
    await rm(dir,{recursive:true,force:true});
  }
});


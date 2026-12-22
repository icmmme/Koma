import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";
import {fileURLToPath} from "node:url";
import assert from "node:assert/strict";

const expected = ["device_status","activity_timeline","activity_summary","health_summary",
  "browser_summary","data_freshness","daily_review","presence_snapshot","recent_activity"];

function validate(name, value) {
  if (name === "device_status") {
    for (const device of JSON.parse(value)) {
      assert.equal(typeof device.is_idle,"boolean");
      assert.equal(typeof device.is_charging,"boolean");
    }
  }
  if (name === "presence_snapshot") {
    const snapshot = JSON.parse(value);
    for (const field of ["as_of","presence","confidence","devices","recent_activity_30m",
      "continuous_active_min","late_night_active_min","sleep_and_health","freshness_warnings"])
      assert.ok(Object.hasOwn(snapshot,field), "Missing " + field);
  }
  if (name === "recent_activity") {
    const {items} = JSON.parse(value);
    assert.ok(Array.isArray(items) && items.length <= 40);
  }
  if (name === "recent_activity" || name === "presence_snapshot")
    assert.ok(!/"(?:\w*title|lat|lng|url|location_logs)"\s*:/i.test(value), "Unexpected sensitive field");
}

const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
  ["KOMA_READ_TOKEN_FILE","KOMA_READ_TOKEN","KOMA_API_URL","SYSTEMROOT","PATH"].includes(k.toUpperCase())));
const client = new Client({name:"koma-check",version:"1.0.0"});
try {
  await client.connect(new StdioClientTransport({
    command:process.execPath,args:[fileURLToPath(new URL("./mcp-server.mjs",import.meta.url))],env
  }));
  const {tools} = await client.listTools();
  assert.deepEqual(tools.map(t => t.name).sort(), expected.slice().sort());
  for (const tool of tools) {
    assert.equal(tool.annotations?.readOnlyHint, true, `${tool.name} missing readOnlyHint`);
    assert.notEqual(tool.annotations?.destructiveHint, true, `${tool.name} destructive`);
  }
  for (const name of expected) {
    const result = await client.callTool({name,arguments:{}});
    if (result.isError || !result.content[0]?.text) {
      console.error(name,"failed",result.content[0]?.text?.slice(0,90));
      process.exitCode=1;
    } else {
      validate(name,result.content[0].text);
      console.log(name,"OK");
    }
  }
} finally { await client.close(); }

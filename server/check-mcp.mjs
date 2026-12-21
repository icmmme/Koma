import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";
import {fileURLToPath} from "node:url";

const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
  ["KOMA_READ_TOKEN_FILE","KOMA_READ_TOKEN","KOMA_API_URL","SYSTEMROOT","PATH"].includes(k.toUpperCase())));
const client = new Client({name:"koma-check",version:"1.0.0"});
try {
  await client.connect(new StdioClientTransport({
    command:process.execPath,args:[fileURLToPath(new URL("./mcp-server.mjs",import.meta.url))],env
  }));
  const {tools} = await client.listTools();
  for (const {name} of tools) {
    const result = await client.callTool({name,arguments:{}});
    if (result.isError || !result.content[0]?.text) {
      console.error(name,"failed",result.content[0]?.text?.slice(0,90));
      process.exitCode=1;
    } else {
      console.log(name,"OK",name==="data_freshness" ? JSON.parse(result.content[0].text) : "");
    }
  }
} finally { await client.close(); }

// Run after building web/dist-web and server/dist. Uses a temporary database.
import { createRequire } from "node:module";
import { hostedSite } from "./web-fixture.mjs";
import { mkdtemp } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { setTimeout as pause } from "node:timers/promises";

const { chromium }=createRequire(import.meta.url)("playwright");
const dir=await mkdtemp(join(tmpdir(),"koma-web-"));
const key=randomUUID(), write=randomUUID();
const collector=spawn(process.execPath,["server/dist/collector.mjs"],{stdio:"inherit",env:{
  ...process.env,KOMA_DB_PATH:join(dir,"test.db"),KOMA_INGEST_TOKEN:write,KOMA_READ_TOKEN:key,KOMA_PORT:"29849"
}});
const site=hostedSite("http://127.0.0.1:29849");
site.listen(0,"127.0.0.1");
await once(site,"listening");
const url="http://127.0.0.1:"+site.address().port;
const browser=await chromium.launch({headless:true,channel:"chromium"});
try {
  await pause(300);
  assert.equal(collector.exitCode,null);
  async function post(path,body) {
    const r=await fetch(url+path,{method:"POST",headers:{Authorization:"Bearer "+write},body:JSON.stringify(body)});
    assert.ok(r.ok);
  }
  const now=Date.now();
  for(const platform of ["windows","android"]){
    const d={platform,device_id:platform,name:platform==="windows"?"工作电脑":"手机"};
    await post("/api/heartbeat",d);
    await post("/api/activity",{...d,segments:[{app_name:"Chrome",start_utc_ms:now-600000,end_utc_ms:now}]});
  }
  await post("/v1/browser/events",{device_id:"windows",events:[{domain:"example.org",start_utc_ms:now-300000,end_utc_ms:now}]});
  for(const width of [1360,390,320]){
    const page=await browser.newPage({viewport:{width,height:850}});
    page.setDefaultTimeout(4500);
    page.on("pageerror",e=>console.error(e.message));
    await page.goto(url);
    const input=page.locator('input[name=key]');
    const trust=page.getByRole("checkbox",{name:"信任此设备"});
    await trust.waitFor();
    assert.equal(await trust.isChecked(),false);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    const trusted=width!==1360;
    if(trusted) await trust.check();
    if(width===390) await page.screenshot({path:join(dir,"login390.png")});
    await input.fill(write);
    await page.getByText("进入 Koma").click();
    await page.getByRole("alert").waitFor();
    assert.equal(await trust.isChecked(),trusted);
    assert.equal(await input.inputValue(),"");
    await input.fill(key);
    await page.getByText("进入 Koma").click();
    await page.locator(".overview-summary").waitFor();
    const cookie=(await page.context().cookies()).find(c=>c.name==="__Host-koma");
    assert.ok(cookie?.httpOnly && cookie.secure && cookie.sameSite==="Strict");
    assert.ok(Math.abs(cookie.expires-Date.now()/1000-(trusted?30*86400:43200))<10);
    await page.reload();
    await page.locator(".overview-summary").waitFor();
    assert.equal(await page.evaluate(()=>document.cookie),"");
    assert.equal(await page.evaluate(()=>fetch("/api/heartbeat",{method:"POST",headers:{"X-Koma-Web":"1"},body:"{}"}).then(r=>r.status)),401);
    for(const id of ["overview","timeline","review","health","sync"]){
      await page.locator('nav a[href="#'+id+'"]').click();
      await page.locator('nav a[href="#'+id+'"][aria-current]').waitFor();
      if(id==="timeline") await page.locator(".journal-sites").waitFor();
      if(id==="review") assert.ok((await page.locator(".day-numbers").innerText()).includes("10 分"));
      if(id==="sync") await page.locator(".sync-row").first().waitFor();
      const w=await page.evaluate(()=>document.documentElement.scrollWidth);
      if(width===390||width===1360) await page.screenshot({path:join(dir,id+width+".png")});
      assert.ok(w<=width+1,id+" "+width+" overflow "+w+" "+dir);
    }
    await page.locator('nav a[href="#review"]').click();
    await page.locator(".day-bars button").first().click();
    await page.locator('.journal-hour-hit button[aria-pressed=true]').waitFor({state:"attached"});
    await page.getByText("退出",{exact:true}).click();
    await input.waitFor();
    assert.equal(await trust.isChecked(),false);
    assert.ok(!(await page.context().cookies()).some(c=>c.name==="__Host-koma"));
    await page.reload();
    await input.waitFor();
    console.log(width,"OK",dir);
    await page.close();
  }
}finally{await browser.close();site.close();collector.kill();}


import test from "node:test";
import assert from "node:assert/strict";
import {buildPresenceSnapshot, buildRecentActivity, classifyDomain, shanghaiIso} from "./presence.mjs";

const min = 60000;
const at = time => Date.parse("2026-12-22T" + time + ":00+08:00");
const nowMs = at("11:00");
const pc = {device_id:"pc", platform:"windows", online:false, is_idle:false};
const band = {device_id:"watch", platform:"band", online:true, is_idle:false};
const app = (start,end,extra = {}) => ({
  device_id:"pc", app_name:"Code", start_utc_ms:start, end_utc_ms:end, ...extra
});
const day = (segments,extra = {}) => ({swimlanes:[{...pc,segments}], ...extra});
const snapshot = (devices, todayDay = {}, time = nowMs, diagnostics = {}) =>
  buildPresenceSnapshot({nowMs:time,todayDay:{...todayDay,devices},diagnostics});
function state(result, presence, confidence) {
  assert.deepEqual([result.presence,result.confidence],[presence,confidence]);
}

test("Shanghai time and exact domain boundaries", () => {
  assert.equal(shanghaiIso(at("11:42")),"2026-12-22T11:42:00+08:00");
  assert.deepEqual(["WWW.GitHub.com","chatgpt.com","www.bilibili.com","reddit.com","zhihu.com",
    "jd.com","notgithub.com","github.com/path?private"].map(classifyDomain),
    ["dev","ai","video","social","reading","shopping","other","other"]);
});

test("presence precedence, offline history, and band exclusion", () => {
  const sleep = {health:{awake_status:"asleep"}};
  state(snapshot([{...pc,online:true}],sleep),"active","high");
  state(snapshot([pc],day([app(nowMs-9*min,nowMs-5*min)],sleep)),"active","high");
  const idle = {...pc,online:true,is_idle:true};
  state(snapshot([idle],sleep),"likely_sleeping","high");
  state(snapshot([idle,band]),"idle","high");
  state(snapshot([{...pc,last_seen_utc_ms:nowMs-15*min}]),"away","medium");
  state(snapshot([{...pc,last_seen_utc_ms:nowMs-61*min},band]),"away","low");
  state(snapshot([band]),"unknown","low");
  state(snapshot([]),"unknown","low");
});

test("sleep coverage and nighttime heuristic need independent evidence", () => {
  const t = at("01:20");
  const sleep = {start_utc_ms:t-60*min,end_utc_ms:t+min,duration_min:61,deep_min:18,rem_min:9,score:78};
  const result = snapshot([], {health:{sleep,steps:42,hr_latest:64,hr_latest_utc_ms:t-min}}, t);
  state(result,"likely_sleeping","high");
  assert.deepEqual(result.sleep_and_health,{sleep:{duration_min:61,deep_min:18,rem_min:9,score:78,
    start_local:shanghaiIso(at("00:20")),end_local:shanghaiIso(at("01:21"))},
    steps_today:42,hr_latest:64,hr_age_min:1});
  const screen = {...pc,last_seen_utc_ms:t-45*min};
  state(snapshot([screen],{},t),"away","medium");
  state(snapshot([screen,band],{},t),"likely_sleeping","medium");
  state(snapshot([screen],{health:{hr_latest:61,hr_latest_utc_ms:t-min}},t),"likely_sleeping","medium");
  state(snapshot([{...screen,last_seen_utc_ms:t-44*min},band],{},t),"away","medium");
});

test("midnight union, overlapping devices, breaks and stale session", () => {
  const t = at("00:00");
  const run = gap => buildPresenceSnapshot({nowMs:t+20*min,
    yesterdayDay:day([app(t-20*min,t)]),
    todayDay:day([app(t+gap*min,t+19*min),app(t+17*min,t+20*min,{device_id:"phone"})])});
  assert.equal(run(14).continuous_active_min,26);
  assert.equal(run(15).continuous_active_min,5);
  assert.equal(snapshot([],day([app(t,t+min)])).continuous_active_min,0);
});

test("late night starts at 23:30 and resets at 05:00", () => {
  const t = at("00:00");
  const yesterdayDay = day([app(t-50*min,t)]);
  const todayDay = day([app(t,t+100*min),app(at("23:10"),at("23:58"))]);
  for (const [time,value] of [["23:45",15],["01:20",110],["05:00",0],["11:00",0]])
    assert.equal(buildPresenceSnapshot({nowMs:at(time),todayDay,yesterdayDay}).late_night_active_min,value);
});

test("summary falls back only when both categories are empty, clips and ranks", () => {
  const site = {domain:"www.youtube.com",device_id:"pc",media_playing:true,
    start_utc_ms:nowMs-65*min,end_utc_ms:nowMs-41*min};
  const segments = [app(nowMs-41*min,nowMs-31*min),app(nowMs-29*min,nowMs,{is_idle:true}),
    app(nowMs-20*min,nowMs,{is_blacklisted:true,app_name:"hidden"})];
  const summary = () => snapshot([],day(segments,{browser_segments:[site]})).recent_activity_30m;
  assert.deepEqual(summary(),{window_min:60,top_apps:[{app_name:"Visual Studio Code",duration_min:10}],
    top_sites:[{domain:site.domain,category:"video",duration_min:19,audible:true}],audible:true});
  site.end_utc_ms = nowMs-min;
  assert.equal(summary().window_min,30);
  assert.deepEqual(summary().top_apps,[]);
  assert.equal(summary().top_sites[0].duration_min,29);
  for (let i=1;i<=4;i++) segments.push(app(nowMs-i*min,nowMs,{app_name:String(i)}));
  assert.deepEqual(summary().top_apps.map(a => a.app_name),["4","3","2"]);
});

test("freshness uses diagnostics, excludes band and reports missing sources", () => {
  const result = snapshot([pc,band],{},nowMs,{
    devices:[{...pc,last_seen_utc_ms:nowMs-25*min},{device_id:"phone",platform:"android",last_seen_utc_ms:nowMs-120*min}],
    latest_activity_ms:nowMs-31*min,health:{latest_hr_ms:nowMs-61*min}
  });
  assert.deepEqual(result.freshness_warnings.sort(),
    ["activity_stale_31m","android_stale_120m","hr_stale_61m","windows_stale_25m"]);
  assert.deepEqual(snapshot([]).freshness_warnings,["devices_missing","hr_missing","activity_missing"]);
});

test("recent activity clips, merges across days per device and separates idle", () => {
  const t = at("00:00");
  const days = [day([app(t-10*min,t)]),day([app(t,t+min),app(t,t+min,{device_id:"phone"}),
    app(t+min,t+5*min,{is_idle:true})])];
  const run = minutes => buildRecentActivity({nowMs:t+2*min,days,minutes,deviceId:"pc"});
  assert.equal(run().minutes,120);
  assert.equal(run(999).minutes,480);
  const result = run(2);
  assert.equal(result.minutes,5);
  assert.equal(result.truncated,false);
  assert.deepEqual(result.items.map(x => [x.duration_min,x.is_idle]),[[4,false],[1,true]]);
  assert.equal(result.items[0].start,result.from);
  assert.equal(result.items[1].end,result.to);
});

test("recent activity merges aliases per device and private time stays anonymous", () => {
  const data = day([
    app(nowMs-12*min,nowMs-8*min,{app_name:"Weixin.EXE"}),
    app(nowMs-8*min,nowMs-4*min,{app_name:"WeChat.app"}),
    app(nowMs-6*min,nowMs-2*min,{device_id:"phone",app_name:"com.tencent.mm"}),
    app(nowMs-4*min,nowMs,{app_name:"hidden.exe",is_blacklisted:true}),
    app(nowMs-2*min,nowMs,{device_id:"phone",is_idle:true}),
  ]);
  const recent = buildRecentActivity({nowMs,days:[data]});
  assert.deepEqual(recent.items.map(r => [r.device_id,r.app_name,r.duration_min,r.is_idle]),[
    ["pc","微信",8,false],["phone","微信",4,false],["phone","Visual Studio Code",2,true],
  ]);
  const status = snapshot([pc],data);
  assert.deepEqual(status.recent_activity_30m.top_apps,[{app_name:"微信",duration_min:12}]);
  assert.equal(status.continuous_active_min,12);
  assert.doesNotMatch(JSON.stringify([recent,status]),/hidden/);
});

test("latest 40 in ascending order and strict redaction in both outputs", () => {
  const secret = {title:"SENSITIVE_WINDOW",url:"https://example.com/?SECRET_QUERY",lat:31.12345,lng:121.98765};
  const segments = Array.from({length:45},(_,i) => app(nowMs-(45-i)*min,nowMs-(44-i)*min,
    {...secret,app_name:"app"+i}));
  segments.push(app(nowMs-min,nowMs,{app_name:"PRIVATE_APP",is_blacklisted:true}));
  const site = {...secret,device_id:"pc",domain:"github.com",start_utc_ms:nowMs-min,end_utc_ms:nowMs,media_playing:true};
  const data = day(segments,{browser_segments:[site,{...site,domain:secret.url}],locations:[secret],location_logs:[secret]});
  const result = buildRecentActivity({nowMs,days:[data]});
  assert.equal(result.total_count,46);
  assert.equal(result.truncated,true);
  assert.equal(result.items.length,40);
  assert.equal(result.items[0].app_name,"app6");
  assert.equal(result.items.at(-1).category,"dev");
  assert.equal(result.items.at(-1).audible,true);
  const snap = snapshot([{...pc,current_title:secret.title,current_app:null}],data);
  assert.equal(snap.devices[0].current_app,"");
  for (const value of [result,snap]) assert.doesNotMatch(JSON.stringify(value),
    /SENSITIVE_WINDOW|SECRET_QUERY|PRIVATE_APP|31\.12345|121\.98765|https?:|"(?:current_title|title|url|lat|lng|location_logs|locations)"/);
});

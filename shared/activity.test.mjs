import test from "node:test";
import assert from "node:assert/strict";
import { dayHours, hourlyActivities, reviewDay, selectActivity, summarizeDay } from "./activity.mjs";

const min = 60000;
function segment(from, to, extra = {}) {
  return {device_id:"pc", platform:"windows", start_utc_ms:from, end_utc_ms:to,
    duration_ms:to-from, app_name:"Weixin.exe", ...extra};
}

test("hour filtering uses exact overlap but preserves original and idle records for CSV", () => {
  const hours = dayHours("2026-12-07", "Asia/Shanghai");
  const t = hours[11];
  const crossing = segment(t-10*min,t+20*min,{hour:10});
  const idle = segment(t+20*min,t+80*min,{is_idle:true,hour:11});
  const data = [segment(t-15*min,t),crossing,idle,segment(t+60*min,t+90*min)];
  const {items,breakdown} = selectActivity(data,hours,11);
  assert.deepEqual(items,[crossing,idle]);
  assert.equal(items[0].start_utc_ms,t-10*min);
  assert.equal(items[1].end_utc_ms,t+80*min);
  assert.deepEqual(breakdown,[{app_name:"微信",duration_ms:20*min,pct:100}]);
  const summary = summarizeDay([crossing,idle],hours);
  const buckets = hourlyActivities(summary.segments,hours);
  assert.deepEqual(buckets.map(b=>[b.hour,b.total_ms]),[[12,0],[11,20*min],[10,10*min]]);
  assert.deepEqual(buckets[1].items.map(x=>[x.hour,x.start_utc_ms,x.end_utc_ms]),[
    [11,t+20*min,t+60*min],[11,t,t+20*min],
  ]);
  assert.equal(crossing.duration_ms,30*min);
});

test("legacy days use all swimlanes and mask private intervals in app totals", () => {
  const date = "2026-12-07", tz = "America/Los_Angeles";
  const start = Date.parse(date+"T00:00:00-08:00");
  const {activity_stats,app_breakdown} = reviewDay({date,tz,app_breakdown:[],swimlanes:[
    {segments:[segment(start-min,start+45*min),segment(start+45*min,start+60*min,{is_idle:true})]},
    {segments:[segment(start+30*min,start+60*min,{device_id:"phone",app_name:"secret",is_blacklisted:true})]},
    {segments:[segment(start,start+60*min,{platform:"watch",device_id:"band"})]},
  ]});
  assert.deepEqual([activity_stats.device_total_ms,activity_stats.active_ms,activity_stats.duplicate_ms],
    [75*min,60*min,15*min]);
  assert.deepEqual(app_breakdown,[{app_name:"微信",duration_ms:45*min,pct:60},
    {app_name:"私密活动",duration_ms:30*min,pct:40}]);
});

test("skipped and repeated local hours use elapsed time including both fall-back occurrences", () => {
  for (const [date,offset,total,hour,elapsed] of [
    ["2026-03-08","-08:00",23,2,0], ["2026-11-01","-07:00",25,1,120],
  ]) {
    const hours = dayHours(date,"America/Los_Angeles");
    const start = Date.parse(date+"T00:00:00"+offset);
    const summary = summarizeDay([segment(start-min,start+26*60*min)],hours);
    assert.equal(summary.segments[0].start_utc_ms,start);
    assert.equal(summary.activity_stats.active_ms,total*60*min);
    assert.equal(summary.activity_stats.hourly_active_ms[hour],elapsed*min);
    assert.equal(hourlyActivities(summary.segments,hours).find(b=>b.hour===hour)?.total_ms ?? 0,elapsed*min);
  }
});

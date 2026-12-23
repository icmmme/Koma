import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";
import assert from "node:assert/strict";
import { ingestActivity, ingestHeartbeat } from "../domain/ingest.ts";
import { queryDay, queryJournal, queryOverview } from "../domain/query.ts";
import { ingestHealthPayload } from "../domain/health.ts";

function fixture() {
  let readCount = 0;
  const sql = new DatabaseSync(":memory:");
  for (const name of ["0001_init", "0002_activity_time", "0003_events"]) {
    sql.exec(readFileSync(new URL(`../migrations/${name}.sql`, import.meta.url), "utf8"));
  }
  const prepare = sql.prepare.bind(sql);
  sql.prepare = query => {
    const stmt = prepare(query);
    for (const method of ["get", "all"]) {
      const read = stmt[method].bind(stmt);
      stmt[method] = (...args) => { readCount++; return read(...args); };
    }
    return stmt;
  };
  const writes = () => sql.prepare("SELECT total_changes() AS n").get().n;
  return { db: sql, sql, writes, reads: () => readCount };
}

it("coalesces unchanged heartbeats, preserves changes and rejects stale state", () => {
  const { db, sql, writes } = fixture();
  const beat = (time, app) => ingestHeartbeat(db, { device_id: "pc", current_app: app }, "UTC", time);
  beat(1000, "A");
  beat(61000, "A");
  assert.equal(writes(), 1);
  beat(121000, "A");
  beat(122000, "B");
  beat(121500, "A");
  assert.equal(writes(), 3);
  assert.equal(sql.prepare("SELECT current_app FROM devices").get().current_app, "B");
  sql.close();
});

it("clips overnight records to the requested zone and separates device totals from active time", () => {
  const {db, sql, reads} = fixture();
  const date = "2026-12-07", tz = "Asia/Kathmandu", min = 60000;
  const midnight = Date.parse(date + "T00:00:00+05:45");
  const now = midnight + 2 * 86400000;
  const segment = (start, end, app_name, flags) => ({
    start_utc_ms: midnight + start * min, end_utc_ms: midnight + end * min, app_name, ...flags,
  });
  try {
    ingestActivity(db, {device_id:"pc", segments:[
      segment(-20,-10,"previous"), segment(-10,20,"Weixin.exe"),
      segment(50,80,"WeChat.app"), segment(80,121,"idle",{is_idle:true}),
      segment(1430,1450,"hidden",{is_blacklisted:true,title:"private title"}),
    ]}, tz);
    ingestActivity(db, {device_id:"phone", platform:"android", segments:[
      segment(10,25,"com.tencent.mm"), segment(60,70,"Chrome.exe"),
    ]}, tz);
    const overview = queryOverview(db,date,"private",tz,now);
    assert.partialDeepStrictEqual(overview.stats, {day_total_ms:85*min,active_ms:65*min,duplicate_ms:20*min,
      first_date:"2026-12-06",last_date:"2026-12-08",span_days:3});
    assert.equal(overview.devices.find(d=>d.device_id==="pc").today_duration_ms, 60*min);
    assert.deepEqual(overview.app_breakdown[0], {app_name:"微信",duration_ms:65*min,pct:76});
    const beforeDay = reads();
    const day = queryDay(db,date,null,"public",tz,now);
    const dayReads = reads() - beforeDay;
    assert.deepEqual(day.app_breakdown, overview.app_breakdown);
    assert.doesNotMatch(JSON.stringify(day), /hidden|private title|previous/);
    assert.deepEqual(day.activity_stats.hourly_active_ms.slice(0,3), [35*min,20*min,0]);
    assert.deepEqual(day.hourly_activities.map(b=>[b.hour,b.total_ms]), [[23,10*min],[2,0],[1,30*min],[0,45*min]]);
    const pc = day.swimlanes.find(l=>l.device_id==="pc").segments;
    assert.partialDeepStrictEqual(pc[0], {start_utc_ms:midnight,duration_ms:20*min,hour:0});
    assert.partialDeepStrictEqual(pc.at(-1), {end_utc_ms:midnight+1440*min,app_name:"私密活动",title:""});

    const beforeJournal = reads();
    const journal = queryJournal(db,date,null,"public",tz,now);
    // Only the global date range needs an additional read beyond the day view.
    assert.ok(reads() - beforeJournal <= dayReads + 1);
    const {hourly_activities, ...details} = day;
    assert.deepEqual(journal, {...details, stats: overview.stats});
    const phone = queryJournal(db,date,"phone","private",tz,now);
    assert.deepEqual(phone.stats, {...overview.stats,day_total_ms:25*min,active_ms:25*min,duplicate_ms:0});
    assert.deepEqual(phone.swimlanes.map(lane=>lane.device_id), ["phone"]);
    assert.equal(phone.activity_stats.device_total_ms, 25*min);
    assert.deepEqual(phone.app_breakdown.map(app=>app.duration_ms), [15*min,10*min]);
    const missing = queryJournal(db,date,"missing","private",tz,now);
    assert.deepEqual(missing.swimlanes, []);
    assert.deepEqual(missing.stats, {...overview.stats,day_total_ms:0,active_ms:0,duplicate_ms:0});

    const next = queryDay(db,"2026-12-08","pc","private",tz);
    assert.partialDeepStrictEqual(next.swimlanes[0].segments, [{duration_ms:10*min,hour:0}]);
    assert.equal(next.activity_stats.device_total_ms, 10*min);
  } finally { sql.close(); }
});

it("keeps the full application ranking after alias aggregation", () => {
  const {db, sql} = fixture();
  const start = Date.parse("2026-12-07T00:00:00Z");
  try {
    const segments = Array.from({length:14}, (_, i) => ({
      start_utc_ms:start+i*1000, end_utc_ms:start+(i+1)*1000,
      app_name:i===0 ? "code.exe" : i===13 ? "Visual Studio Code" : `App ${i}`,
    }));
    ingestActivity(db, {device_id:"pc", segments}, "UTC");
    const overview = queryOverview(db,"2026-12-07","private","UTC");
    assert.equal(overview.app_breakdown.length, 13);
    assert.deepEqual(overview.app_breakdown[0], {app_name:"Visual Studio Code",duration_ms:2000,pct:14});
    assert.equal(overview.app_breakdown.reduce((sum,app)=>sum+app.duration_ms,0), 14000);
  } finally { sql.close(); }
});

it("replays a complete heart-rate window without writing or double counting", () => {
  const { db, sql, writes } = fixture();
  const base = Date.parse("2026-12-01T12:00:00Z");
  const sync = values => ingestHealthPayload(db, {
    date: "2026-12-01", hr_bucket_snapshot: true, band_updated_utc_ms: base + 2000,
    heart_rate: values.map(([ms, value]) => ({ timestamp: base + ms, value })),
  }, "UTC", base + 5000);
  sync([[0, 60], [2000, 90]]);
  const n = writes();
  sync([[0, 60], [2000, 90]]);
  assert.equal(writes(), n);
  sync([[0, 60], [1000, 60], [2000, 90]]);
  assert.partialDeepStrictEqual(sql.prepare("SELECT sample_count, avg_bpm FROM health_hr_buckets").get(), { sample_count: 3, avg_bpm: 70 });
  sql.close();
});

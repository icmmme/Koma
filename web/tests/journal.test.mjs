import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "vite";

test("local journal clips midnight, counts private time once and excludes idle time", async (t) => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false } });
  t.after(() => server.close());
  const { localJournal, journalEntries, journalSelection, deviceDisplayName } = await server.ssrLoadModule("/src/journal/model.ts");
  const date = "2026-01-14";
  const midnight = new Date(`${date}T00:00:00`).getTime();
  const minute = 60_000;
  const segment = (from, to, flags = {}) => ({
    start_utc_ms: midnight + from * minute, end_utc_ms: midnight + to * minute,
    app_name: "editor.exe", title: "document", is_idle: false, is_blacklisted: false, ...flags,
  });
  const current = segment(3, 4);
  const journal = {
    date, first_date: "2026-01-13", last_date: date, current,
    segments: [segment(-1, 1), segment(1, 2, { is_blacklisted: true }), segment(2, 3, { is_idle: true }), current],
  };
  const status = { settings: { cloud_device_id: "pc", cloud_device_name: "办公室" },
    collector: { status: "running", last_signal_ms: current.end_utc_ms } };
  const { day } = localJournal(journal, status);
  assert.equal(day.stats.day_total_ms, 3 * minute);
  assert.equal(day.activity_stats.hourly_active_ms[0], 3 * minute);
  assert.equal(day.stats.span_days, 2);
  assert.equal(day.devices[0].name, "办公室");
  assert.equal(deviceDisplayName("pc", "   "), "pc");
  const entries = journalEntries(day.swimlanes[0].segments, day.swimlanes);
  assert.equal(entries.at(-1).start, midnight);
  const hidden = entries.find(entry => entry.start === midnight + minute);
  assert.equal(hidden.name, "私密活动");
  assert.equal(hidden.detail, "");
  const phone = { device_id: "phone", platform: "android", point_events: [], segments: [
    { ...segment(55, 65), device_id:"phone", app_name:"Wechat", duration_ms:10*minute, hour:0 },
  ] };
  const legacy = { ...day, activity_stats: undefined, app_breakdown: [], swimlanes: [...day.swimlanes, phone] };
  assert.equal(journalSelection(legacy, "", null).breakdown[0].duration_ms, 10 * minute);
  assert.equal(journalSelection(legacy, "pc", null).breakdown.length, 2);
  const filtered = journalSelection(legacy, "phone", 1);
  assert.equal(filtered.breakdown[0].duration_ms, 5 * minute);
  assert.equal(filtered.items[0].start_utc_ms, midnight + 55 * minute);
});

test("old Collector fallback pins the date and never retries auth or server failures", async (t) => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false } });
  t.after(() => server.close());
  const { readJournal } = await server.ssrLoadModule("/src/api/monitor.ts");
  const date = "2026-12-31";
  for (const status of [404, 405]) {
    const read = async (url) => {
      if (url === "/journal") return new Response(null, {status});
      if (url === "/day") return Response.json({date, swimlanes: [], hourly_activities: []});
      if (url === "/overview?date=" + date) return Response.json({date, stats: {day_total_ms: 0}});
      throw Error("unexpected date " + url);
    };
    assert.deepEqual(await readJournal("", null, read), {date, swimlanes: [], stats: {day_total_ms: 0}});
    await assert.rejects(readJournal("", null, url => url.startsWith("/overview")
      ? Response.json({date: "2027-01-01"}) : read(url)), /日期不一致/);
  }
  for (const status of [401, 403, 500]) {
    await assert.rejects(readJournal("", date, async url => url.startsWith("/journal")
      ? new Response(null, {status}) : Response.json({ date })), new RegExp(status === 401 ? "凭证" : String(status)));
  }
  await assert.rejects(readJournal("", date, async () => new Response("bad JSON")), SyntaxError);
});

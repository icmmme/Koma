import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { ingestHeartbeat } from "../src/ingest";
import { ingestHealthPayload } from "../src/health";

// Execute actual Worker SQL against the project schema. D1 uses ?1, ?2, ... parameters.
function fixture() {
  const sql = new DatabaseSync(":memory:");
  sql.exec(readFileSync(new URL("../migrations/0001_init.sql", import.meta.url), "utf8"));
  const db = {
    prepare(query) {
      const stmt = sql.prepare(query);
      return { bind(...values) {
        const args = Object.fromEntries(values.map((value, i) => ["?" + (i + 1), value]));
        return { first: () => stmt.get(args), run: () => stmt.run(args) };
      } };
    },
    batch: statements => statements.map(stmt => stmt.run()),
  };
  const writes = () => sql.prepare("SELECT total_changes() AS n").get().n;
  return { db, sql, writes };
}

it("coalesces unchanged heartbeats, preserves changes and rejects stale state", async () => {
  const { db, sql, writes } = fixture();
  const beat = (time, app) => ingestHeartbeat(db, { device_id: "pc", current_app: app }, "UTC", time);
  await beat(1000, "A");
  await beat(61000, "A");
  expect(writes()).toBe(1);
  await beat(121000, "A");
  await beat(122000, "B");
  await beat(121500, "A");
  expect(writes()).toBe(3);
  expect(sql.prepare("SELECT current_app FROM devices").get().current_app).toBe("B");
  sql.close();
});

it("replays a complete heart-rate window without writing or double counting", async () => {
  const { db, sql, writes } = fixture();
  const base = Date.parse("2026-12-01T12:00:00Z");
  const sync = values => ingestHealthPayload(db, {
    date: "2026-12-01", hr_bucket_snapshot: true, band_updated_utc_ms: base + 2000,
    heart_rate: values.map(([ms, value]) => ({ timestamp: base + ms, value })),
  }, "UTC", base + 5000);
  await sync([[0, 60], [2000, 90]]);
  const n = writes();
  await sync([[0, 60], [2000, 90]]);
  expect(writes()).toBe(n);
  await sync([[0, 60], [1000, 60], [2000, 90]]);
  expect(sql.prepare("SELECT sample_count, avg_bpm FROM health_hr_buckets").get())
    .toMatchObject({ sample_count: 3, avg_bpm: 70 });
  sql.close();
});

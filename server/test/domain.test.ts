import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  bucket5MinUtcMs,
  mergeHeartRateSampleIntoBucket,
  mergeSleepSessionList,
  normalizeSleepSession,
} from "../domain/health.ts";
import { inferAwakeStatus, redactActivityRow } from "../domain/query.ts";
import { formatLocalDate, formatLocalHour } from "../domain/tz.ts";

describe("Collector time zones", () => {
  it("keeps local dates and hours separate across alternating time zones", () => {
    const midnight = new Date("2026-12-07T16:00:00Z");
    assert.equal(formatLocalDate(midnight), "2026-12-08");
    assert.equal(formatLocalDate(midnight, "America/Los_Angeles"), "2026-12-07");
    assert.equal(formatLocalDate(midnight, ""), "2026-12-08");
    assert.equal(formatLocalHour(midnight), 0);
    assert.equal(formatLocalHour(midnight, "America/Los_Angeles"), 8);
    assert.equal(formatLocalHour(midnight, ""), 0);
  });

  it("uses the offset at the timestamp when a cached zone crosses daylight saving time", () => {
    const tz = "America/Los_Angeles";
    assert.equal(formatLocalHour(new Date("2026-03-08T09:59:00Z"), tz), 1);
    assert.equal(formatLocalHour(new Date("2026-03-08T10:00:00Z"), tz), 3);
    assert.equal(formatLocalHour(new Date("2026-11-01T08:30:00Z"), tz), 1);
    assert.equal(formatLocalHour(new Date("2026-11-01T09:30:00Z"), tz), 1);
  });
});

describe("band-health-sync sleep normalization and overlap merge", () => {
  it("attributes sleep session to wake date and summarizes stages", () => {
    const session = normalizeSleepSession(
      {
        session_start_time: "2026-12-06T23:30:00+08:00",
        session_end_time: "2026-12-07T07:10:00+08:00",
        duration_seconds: 27600,
        score: 86,
        stages: [
          {
            stage: "5",
            start_time: "2026-12-07T00:00:00+08:00",
            end_time: "2026-12-07T01:30:00+08:00",
            duration_seconds: 5400,
          },
          {
            stage: "4",
            start_time: "2026-12-07T01:30:00+08:00",
            end_time: "2026-12-07T05:30:00+08:00",
            duration_seconds: 14400,
          },
          {
            stage: "6",
            start_time: "2026-12-07T05:30:00+08:00",
            end_time: "2026-12-07T07:00:00+08:00",
            duration_seconds: 5400,
          },
          {
            stage: "3",
            start_time: "2026-12-07T07:00:00+08:00",
            end_time: "2026-12-07T07:10:00+08:00",
            duration_seconds: 600,
          },
        ],
      },
      "Asia/Shanghai"
    );

    assert.notEqual(session, null);
    assert.equal(session?.wake_date_iso, "2026-12-07");
    assert.equal(session?.duration_min, 460);
    assert.equal(session?.deep_min, 90);
    assert.equal(session?.light_min, 240);
    assert.equal(session?.rem_min, 90);
    assert.equal(session?.awake_min, 10);
    assert.equal(session?.score, 86);
  });

  it("replaces overlapping incomplete sleep night and preserves separate nap", () => {
    const partialNight = normalizeSleepSession(
      {
        session_start_time: "2026-12-06T23:40:00+08:00",
        session_end_time: "2026-12-07T06:00:00+08:00",
        duration_seconds: 22800,
      },
      "Asia/Shanghai"
    )!;
    const extendedNight = normalizeSleepSession(
      {
        session_start_time: "2026-12-06T23:40:00+08:00",
        session_end_time: "2026-12-07T07:15:00+08:00",
        duration_seconds: 27300,
      },
      "Asia/Shanghai"
    )!;
    const nap = normalizeSleepSession(
      {
        session_start_time: "2026-12-07T13:10:00+08:00",
        session_end_time: "2026-12-07T13:50:00+08:00",
        duration_seconds: 2400,
      },
      "Asia/Shanghai"
    )!;

    const merged = mergeSleepSessionList([partialNight], [extendedNight, nap]);
    assert.equal(merged.length, 2);
    assert.equal(merged[0].end_utc_ms, extendedNight.end_utc_ms);
    assert.equal(merged[0].duration_min, 455);
    assert.equal(merged[1].duration_min, 40);
  });
});

describe("5-minute heart rate buckets", () => {
  it("groups samples into 5-minute buckets and merges idempotently", () => {
    const ts1 = Date.parse("2026-12-07T10:01:00+08:00");
    const ts2 = Date.parse("2026-12-07T10:04:00+08:00");
    assert.equal(bucket5MinUtcMs(ts1), bucket5MinUtcMs(ts2));

    const first = mergeHeartRateSampleIntoBucket(null, "2026-12-07", ts1, 72);
    const second = mergeHeartRateSampleIntoBucket(first, "2026-12-07", ts2, 84);
    assert.equal(second.min_bpm, 72);
    assert.equal(second.max_bpm, 84);
    assert.equal(second.avg_bpm, 78);
    assert.equal(second.latest_bpm, 84);
    assert.equal(second.sample_count, 2);

    // Re-uploading the exact latest timestamp stays idempotent
    const replay = mergeHeartRateSampleIntoBucket(second, "2026-12-07", ts2, 84);
    assert.equal(replay.sample_count, 2);
    assert.equal(replay.avg_bpm, 78);
  });
});

describe("public vs private redaction", () => {
  it("strips titles and masks blacklisted apps in public mode", () => {
    const normalRow = {
      device_id: "win-1",
      start_utc_ms: Date.parse("2026-12-07T10:00:00+08:00"),
      end_utc_ms: Date.parse("2026-12-07T10:25:00+08:00"),
      app_name: "VS Code",
      title: "secret-repo - index.ts",
      category: "开发",
      is_idle: 0,
      is_blacklisted: 0,
    };
    const secretRow = {
      ...normalRow,
      app_name: "1Password",
      title: "Vault - Bank",
      is_blacklisted: 1,
    };

    const pubNormal = redactActivityRow(normalRow, "桌面主机", "windows", "public", "Asia/Shanghai");
    assert.equal(pubNormal.app_name, "VS Code");
    assert.equal(pubNormal.title, "");

    const privNormal = redactActivityRow(normalRow, "桌面主机", "windows", "private", "Asia/Shanghai");
    assert.equal(privNormal.title, "secret-repo - index.ts");

    const pubSecret = redactActivityRow(secretRow, "桌面主机", "windows", "public", "Asia/Shanghai");
    assert.equal(pubSecret.app_name, "私密活动");
    assert.equal(pubSecret.title, "");
  });

  it("infers awake status from active device heartbeat", () => {
    const now = Date.parse("2026-12-07T14:00:00+08:00");
    const status = inferAwakeStatus(
      [
        {
          device_id: "win-1",
          name: "桌面",
          platform: "windows",
          online: true,
          last_seen_utc_ms: now - 60_000,
          battery_pct: 100,
          is_charging: true,
          current_app: "Code.exe",
          current_title: "",
          is_idle: false,
          status: "online",
          today_duration_ms: 3600_000,
        },
      ],
      null,
      "2026-12-07",
      "Asia/Shanghai",
      now
    );
    assert.equal(status, "awake");
  });
});

import { describe, expect, it } from "vitest";
import { extractBearerToken, timingSafeEqualStrings, verifyBearer } from "../src/auth";
import {
  bucket5MinUtcMs,
  mergeHeartRateSampleIntoBucket,
  mergeSleepSessionList,
  normalizeSleepSession,
} from "../src/health";
import { inferAwakeStatus, redactActivityRow } from "../src/query";
import { formatLocalDate, formatLocalHour } from "../src/tz";

describe("Worker time zones", () => {
  it("keeps local dates and hours separate across alternating time zones", () => {
    const midnight = new Date("2026-12-07T16:00:00Z");
    expect(formatLocalDate(midnight)).toBe("2026-12-08");
    expect(formatLocalDate(midnight, "America/Los_Angeles")).toBe("2026-12-07");
    expect(formatLocalDate(midnight, "")).toBe("2026-12-08");
    expect(formatLocalHour(midnight)).toBe(0);
    expect(formatLocalHour(midnight, "America/Los_Angeles")).toBe(8);
    expect(formatLocalHour(midnight, "")).toBe(0);
  });

  it("uses the offset at the timestamp when a cached zone crosses daylight saving time", () => {
    const tz = "America/Los_Angeles";
    expect(formatLocalHour(new Date("2026-03-08T09:59:00Z"), tz)).toBe(1);
    expect(formatLocalHour(new Date("2026-03-08T10:00:00Z"), tz)).toBe(3);
    expect(formatLocalHour(new Date("2026-11-01T08:30:00Z"), tz)).toBe(1);
    expect(formatLocalHour(new Date("2026-11-01T09:30:00Z"), tz)).toBe(1);
  });
});

describe("auth timing-safe token helpers", () => {
  it("verifies bearer tokens securely and rejects mismatched or short secrets", async () => {
    const token = "koma-secret-token-123456";
    expect(await timingSafeEqualStrings(token, token)).toBe(true);
    expect(await timingSafeEqualStrings(token, "koma-secret-token-123457")).toBe(false);

    const okReq = new Request("https://example.com/api/health", {
      headers: { Authorization: `Bearer ${token}` },
    });
    const badReq = new Request("https://example.com/api/health", {
      headers: { Authorization: "Bearer wrong-token-12345678" },
    });

    expect(extractBearerToken(okReq)).toBe(token);
    expect(await verifyBearer(okReq, token)).toBe(true);
    expect(await verifyBearer(badReq, token)).toBe(false);
    expect(await verifyBearer(okReq, "short")).toBe(false);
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

    expect(session).not.toBeNull();
    expect(session?.wake_date_iso).toBe("2026-12-07");
    expect(session?.duration_min).toBe(460);
    expect(session?.deep_min).toBe(90);
    expect(session?.light_min).toBe(240);
    expect(session?.rem_min).toBe(90);
    expect(session?.awake_min).toBe(10);
    expect(session?.score).toBe(86);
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
    expect(merged).toHaveLength(2);
    expect(merged[0].end_utc_ms).toBe(extendedNight.end_utc_ms);
    expect(merged[0].duration_min).toBe(455);
    expect(merged[1].duration_min).toBe(40);
  });
});

describe("5-minute heart rate buckets", () => {
  it("groups samples into 5-minute buckets and merges idempotently", () => {
    const ts1 = Date.parse("2026-12-07T10:01:00+08:00");
    const ts2 = Date.parse("2026-12-07T10:04:00+08:00");
    expect(bucket5MinUtcMs(ts1)).toBe(bucket5MinUtcMs(ts2));

    const first = mergeHeartRateSampleIntoBucket(null, "2026-12-07", ts1, 72);
    const second = mergeHeartRateSampleIntoBucket(first, "2026-12-07", ts2, 84);
    expect(second.min_bpm).toBe(72);
    expect(second.max_bpm).toBe(84);
    expect(second.avg_bpm).toBe(78);
    expect(second.latest_bpm).toBe(84);
    expect(second.sample_count).toBe(2);

    // Re-uploading the exact latest timestamp stays idempotent
    const replay = mergeHeartRateSampleIntoBucket(second, "2026-12-07", ts2, 84);
    expect(replay.sample_count).toBe(2);
    expect(replay.avg_bpm).toBe(78);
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
      plan_id: "prod",
      plan_name: "个人产品",
      is_idle: 0,
      is_blacklisted: 0,
    };
    const secretRow = {
      ...normalRow,
      app_name: "1Password",
      title: "Vault - Bank",
      plan_name: "Vault",
      is_blacklisted: 1,
    };

    const pubNormal = redactActivityRow(normalRow, "桌面主机", "windows", "public", "Asia/Shanghai");
    expect(pubNormal.app_name).toBe("VS Code");
    expect(pubNormal.title).toBe("");

    const privNormal = redactActivityRow(normalRow, "桌面主机", "windows", "private", "Asia/Shanghai");
    expect(privNormal.title).toBe("secret-repo - index.ts");

    const pubSecret = redactActivityRow(secretRow, "桌面主机", "windows", "public", "Asia/Shanghai");
    expect(pubSecret.app_name).toBe("私密活动");
    expect(pubSecret.title).toBe("");
    expect(pubSecret.plan_name).toBe("私密活动");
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
    expect(status).toBe("awake");
  });
});

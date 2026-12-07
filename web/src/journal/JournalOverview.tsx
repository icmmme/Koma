import { CalendarDays } from "lucide-react";
import type { DeviceStatusDto, HealthSummaryDto } from "../types/monitor";
import { appBreakdown, appDisplayName, dateInZone, deviceDisplayName, durationLabel, isActivityDevice, journalEntries, usableSteps, type JournalBundle } from "./model";
import "./overview.css";

const digits = new Intl.NumberFormat("zh-CN");
const relativeTime = new Intl.RelativeTimeFormat("zh-CN");
const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

function lastSeen(timestamp: number, now: number): string {
  if (!timestamp) return "暂无记录";
  const elapsed = Math.max(0, now - timestamp);
  if (elapsed < minute) return "刚刚";
  if (elapsed < hour) return relativeTime.format(-Math.floor(elapsed / minute), "minute").replace(/\s+/g, "");
  if (elapsed < day) return relativeTime.format(-Math.floor(elapsed / hour), "hour").replace(/\s+/g, "");
  return relativeTime.format(-Math.floor(elapsed / day), "day").replace(/\s+/g, "");
}

function platformLabel(platform: string): string {
  const p = (platform || "").trim().toLowerCase();
  if (p === "windows") return "Windows";
  if (p === "android") return "Android";
  if (p === "band" || p === "watch" || p === "wearable") return "手环";
  if (p === "mac" || p === "macos" || p === "darwin") return "Mac";
  if (p === "ios" || p === "iphone") return "iPhone";
  return platform || "设备";
}

function compactSleepDuration(totalMin: number): string {
  const mins = Math.max(0, Math.round(totalMin));
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h === 0) return `${m}分`;
  return m === 0 ? `${h}小时` : `${h}小时${m}分`;
}

function slashDateNoPad(dateIso: string): string {
  const parts = dateIso.split("-").map(Number);
  if (parts.length !== 3 || parts.some(Number.isNaN)) return dateIso.replaceAll("-", "/");
  return `${parts[0]}/${parts[1]}/${parts[2]}`;
}

function DeviceCards({
  devices,
  now,
  selectedId,
  onSelect,
}: {
  devices: DeviceStatusDto[];
  now: number;
  selectedId: string;
  onSelect: (id: string) => void;
}) {
  return (
    <section className="overview-section" aria-labelledby="overview-devices-title">
      <div className="overview-section-heading">
        <h2 id="overview-devices-title">我的设备</h2>
        {devices.length > 0 && <span>点选设备，查看它的一天</span>}
      </div>
      {devices.length === 0 ? (
        <p className="overview-card overview-empty">暂无已连接设备</p>
      ) : (
        <div className="overview-device-grid">
          {devices.map((device) => {
            const active = selectedId === device.device_id;
            const seen = lastSeen(device.last_seen_utc_ms, now);
            const isBand = device.platform.toLowerCase() === "band";
            const footParts = [seen];
            if (device.battery_pct !== null) {
              footParts.push(`${device.online ? "电量" : "上次电量"} ${device.battery_pct}%`);
              if (device.is_charging) footParts.push("充电中");
            } else if (isBand) {
              footParts.push("华为云同步");
            }
              const displayName = deviceDisplayName(device.device_id, device.name);
              return (
              <button
                type="button"
                className={`overview-card overview-device-card ${active ? "is-selected" : ""}`}
                key={device.device_id}
                aria-pressed={active}
                aria-label={`筛选 ${displayName} 的记录`}
                onClick={() => onSelect(active ? "" : device.device_id)}
              >
                <span className="overview-device-meta">
                  <span>{platformLabel(device.platform)}</span>
                  <span className={device.online ? "overview-online" : ""}>
                    <i />
                    {device.online ? "在线" : "离线"}
                  </span>
                </span>
                <strong>{displayName}</strong>
                <span className="overview-current-app" title={device.current_app || undefined}>
                  {device.is_idle ? "暂时离开" : appDisplayName(device.current_app) || "暂无应用状态"}
                </span>
                <span className="overview-device-foot">{footParts.join(" · ")}</span>
              </button>
            );
          })}
        </div>
      )}
    </section>
  );
}

function HealthCards({
  health,
  clock,
  tz,
  isToday,
}: {
  health: HealthSummaryDto;
  clock: Intl.DateTimeFormat;
  tz: string;
  isToday: boolean;
}) {
  function monthDayClock(timestamp: number): string {
    const stampDate = dateInZone(timestamp, tz);
    const [, m, d] = stampDate.split("-");
    return `${m}/${d} ${clock.format(timestamp)}`;
  }

  const sleep = health.sleep;
  const bandUpdate = health.band_updated_utc_ms === null ? null : clock.format(health.band_updated_utc_ms);
  const bandStamp = health.band_updated_utc_ms === null ? null : monthDayClock(health.band_updated_utc_ms);
  const activeHourCount = Object.values(health.hourly_steps).filter((v) => v > 0).length;

  const metrics: Array<{ label: string; value: string; unit?: string; lines: string[] }> = [
    {
      label: "心率",
      value: health.hr_latest === null ? "—" : digits.format(health.hr_latest),
      unit: "次/分",
      lines:
        health.hr_latest_utc_ms === null
          ? ["暂无测量"]
          : ["上次测量", monthDayClock(health.hr_latest_utc_ms)],
    },
    {
      label: isToday ? "今日步数" : "当日步数",
      value: usableSteps(health) ? digits.format(health.steps) : "—",
      unit: "步",
      lines: usableSteps(health)
        ? [
            activeHourCount > 0
              ? `已覆盖 ${digits.format(activeHourCount)} 个时段`
              : health.distance_m !== null
                ? `里程 ${digits.format(Math.round(health.distance_m))} 米`
                : "华为云累计",
            bandUpdate ? `截至 ${bandUpdate}` : "所选日期累计",
          ]
        : ["暂无步数记录"],
    },
    {
      label: "上次睡眠",
      value: sleep ? compactSleepDuration(sleep.duration_min) : "—",
      lines: sleep
        ? [
            `${monthDayClock(sleep.start_utc_ms)} 至 ${monthDayClock(sleep.end_utc_ms)}`,
            "实睡 · 华为云",
          ]
        : ["暂无睡眠记录"],
    },
    ...(isToday
      ? [
          {
            label: "现在睡了吗",
            value: health.awake_status === "awake" ? "醒着" : health.awake_status === "asleep" ? "睡眠中" : "—",
            lines: [
              health.awake_status === "unknown"
                ? "暂无状态记录"
                : bandStamp
                  ? `手环数据 ${bandStamp}`
                  : "根据设备活动",
            ],
          },
        ]
      : []),
    ...(health.band_battery_pct !== null
      ? [
          {
            label: "手环电量",
            value: `${health.band_battery_pct}%`,
            lines: ["使用电池", bandStamp ?? ""],
          },
        ]
      : []),
    ...(health.spo2_latest !== null
      ? [
          {
            label: "血氧饱和度",
            value: `${Math.round(health.spo2_latest)}%`,
            lines: [
              "上次测量",
              health.spo2_utc_ms !== null ? monthDayClock(health.spo2_utc_ms) : bandStamp ?? "",
            ],
          },
        ]
      : []),
    ...(health.stress_latest !== null
      ? [
          {
            label: "压力指数",
            value: digits.format(health.stress_latest),
            lines: ["手环压力值", bandStamp ?? ""],
          },
        ]
      : []),
  ];

  const hasMetrics = metrics.some((metric) => metric.value !== "—");

  return (
    <section className="overview-section" aria-labelledby="overview-health-title">
      <div className="overview-section-heading">
        <h2 id="overview-health-title">身体状态</h2>
        {bandUpdate && <span>手环 · {bandUpdate} 更新</span>}
      </div>
      {hasMetrics ? (
        <dl className="overview-health-grid">
          {metrics.map(({ label, value, unit, lines }) => (
            <div className="overview-card overview-health-card" key={label}>
              <dt>{label}</dt>
              <dd className="overview-metric-value">
                {value}
                {value !== "—" && unit && <small>{unit}</small>}
              </dd>
              <dd className="overview-metric-detail">
                {lines.filter(Boolean).map((line, i) => (
                  <span key={i}>{line}</span>
                ))}
              </dd>
            </div>
          ))}
        </dl>
      ) : (
        <p className="overview-card overview-empty">当天没有身体记录</p>
      )}
    </section>
  );
}

export function JournalOverview({
  bundle,
  retentionDays,
  clock,
  date,
  today,
  deviceId,
  onDevice,
  onDate,
  onData,
}: {
  bundle: JournalBundle;
  retentionDays: number;
  clock: Intl.DateTimeFormat;
  date: string;
  today: string;
  deviceId: string;
  onDevice: (id: string) => void;
  onDate: (date: string | null) => void;
  onTimeline: (id: string) => void;
  onHealth: () => void;
  onData: () => void;
}) {
  const { day: selectedDay, overview, source } = bundle;
  const stats = overview.stats;
  const activityDevices = overview.devices.filter(isActivityDevice);
  const onlineCount = activityDevices.filter((d) => d.online).length;
  const selectableDevices = selectedDay.devices.filter(isActivityDevice);
  const lanes = selectedDay.swimlanes.filter((lane) => isActivityDevice(lane) && (!deviceId || lane.device_id === deviceId));
  const items = lanes.flatMap((lane) => lane.segments);
  const entries = journalEntries(items, lanes).filter((entry) => entry.kind !== "idle");
  const visibleEntries = entries.slice(0, 50);
  const applications = appBreakdown(items).slice(0, 10);
  const history = stats.span_days > 0 ? slashDateNoPad(stats.first_date) : null;
  const local = source === "local";
  const storageValue = local && retentionDays > 0 ? `${retentionDays} 天` : "长期保留";
  const storageDetail = history ? `现存记录始于 ${history}` : "暂无保存记录";
  const onlineDeviceNames = new Set(
    activityDevices.filter((d) => d.online).map((d) => deviceDisplayName(d.device_id, d.name))
  );

  return (
    <>
      <section className="overview-summary" aria-label="数据概览">
        <div>
          <span>此刻在线</span>
          <strong>
            {onlineCount}
            <small>台</small>
          </strong>
          <p>已连接 {activityDevices.length} 台设备</p>
        </div>
        <div>
          <span>所选日期 · 使用时长</span>
          <strong>{durationLabel(stats.day_total_ms)}</strong>
          <p>{stats.overlap_note ? "各设备累计，可能存在重叠" : "所选日期的设备使用时间"}</p>
        </div>
        <button type="button" onClick={onData}>
          <span>数据保存</span>
          <strong>{storageValue}</strong>
          <p>{storageDetail}</p>
        </button>
      </section>

      <DeviceCards
        devices={activityDevices}
        now={overview.generated_utc_ms}
        selectedId={deviceId}
        onSelect={onDevice}
      />

      <HealthCards
        health={selectedDay.health}
        clock={clock}
        tz={selectedDay.tz}
        isToday={selectedDay.date === today}
      />

      <div className="overview-detail-grid">
        <section className="overview-section" aria-labelledby="overview-activities-title">
          <div className="overview-section-heading">
            <h2 id="overview-activities-title">活动时间线</h2>
            <span>{digits.format(entries.length)} 条</span>
          </div>
          <div className="overview-card overview-activity-card">
            <div className="overview-activity-tools">
              <label className="overview-inline-date">
                <time dateTime={date}>{date.replaceAll("-", "/")}</time>
                <CalendarDays size={13} aria-hidden="true" />
                <input
                  type="date"
                  aria-label="选择日期"
                  value={date}
                  max={today}
                  onInput={(event) => {
                    const value = event.currentTarget.value;
                    if (value && value <= today) onDate(value === today ? null : value);
                  }}
                />
              </label>
              <select
                aria-label="筛选设备"
                value={deviceId}
                onChange={(event) => onDevice(event.target.value)}
              >
                <option value="">全部设备</option>
                {selectableDevices.map((device) => (
                  <option key={device.device_id} value={device.device_id}>
                    {deviceDisplayName(device.device_id, device.name)}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="overview-today-btn"
                disabled={date === today}
                onClick={() => onDate(null)}
              >
                今天
              </button>
            </div>
            {visibleEntries.length ? (
              <ol className="overview-activity-list">
                {visibleEntries.map((entry, idx) => {
                  const durMs = Math.max(0, entry.end - entry.start);
                  const isLiveNewest =
                    idx === 0 &&
                    date === today &&
                    entry.kind === "active" &&
                    onlineDeviceNames.has(entry.device);
                  const durText =
                    entry.kind === "point"
                      ? "单次记录"
                      : isLiveNewest
                        ? "记录中"
                        : durMs < 60_000
                          ? "不足 1 分钟"
                          : durationLabel(durMs);
                  return (
                    <li key={entry.id}>
                      <time>{clock.format(entry.start)}</time>
                      <span className="overview-rail" aria-hidden="true">
                        <span className="overview-dot" />
                        <span className="overview-line" />
                      </span>
                      <div>
                        <strong title={entry.name}>{entry.name}</strong>
                        <span title={entry.detail || entry.device}>
                          {entry.device} · {durText}
                        </span>
                      </div>
                    </li>
                  );
                })}
              </ol>
            ) : (
              <p className="overview-empty">所选范围暂无活动记录</p>
            )}
          </div>
        </section>

        <section className="overview-section" aria-labelledby="overview-apps-title">
          <div className="overview-section-heading">
            <h2 id="overview-apps-title">时间花在哪里</h2>
            <span>所选日期</span>
          </div>
          <div className="overview-card overview-breakdown">
            {applications.length ? (
              <ul>
                {applications.map((app) => (
                  <li key={app.app_name}>
                    <div>
                      <span>{app.app_name}</span>
                      <strong>{durationLabel(app.duration_ms)}</strong>
                    </div>
                    <progress
                      value={app.duration_ms}
                      max={applications[0].duration_ms}
                      aria-label={app.app_name}
                    />
                  </li>
                ))}
              </ul>
            ) : (
              <p className="overview-empty">所选范围暂无使用时长</p>
            )}
          </div>
        </section>
      </div>
    </>
  );
}

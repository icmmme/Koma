import { ArrowRight } from "lucide-react";
import { useRef, type ReactNode } from "react";
import type { DeviceStatusDto, HealthSummaryDto } from "../types/monitor";
import { appBreakdown, appDisplayName, deviceDisplayName, durationLabel, isActivityDevice, journalEntries, measurementTime, usableSteps, type JournalBundle } from "./model";
import "./overview.css";

const digits = new Intl.NumberFormat("zh-CN");
const relativeTime = new Intl.RelativeTimeFormat("zh-CN");
const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const previewLimit = 8;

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
            const activity = device.is_idle ? "暂时离开" : appDisplayName(device.current_app);
            const displayName = deviceDisplayName(device.device_id, device.name);
            let battery: string | null = null;
            if (device.battery_pct !== null) {
              battery = `${device.online ? "电量" : "上次电量"} ${device.battery_pct}%`;
              if (device.online && device.is_charging) battery += " · 充电中";
            }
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
                    <i aria-hidden="true" />
                    {device.online ? "在线" : "离线"}
                  </span>
                </span>
                <strong className="overview-device-name">{displayName}</strong>
                <span className="overview-current-app" title={activity}>{activity || "暂无应用状态"}</span>
                <span className="overview-device-foot">
                  {lastSeen(device.last_seen_utc_ms, now)}{battery && ` · ${battery}`}
                </span>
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
  isToday,
  onOpen,
}: {
  health: HealthSummaryDto;
  clock: Intl.DateTimeFormat;
  isToday: boolean;
  onOpen: () => void;
}) {
  const hasSteps = usableSteps(health);
  const coverage = Object.keys(health.hourly_steps).length;
  const { date, sleep, hr_latest, hr_latest_utc_ms, spo2_latest, spo2_utc_ms, stress_latest, band_updated_utc_ms } = health;
  const awake = isToday ? health.awake_status : "unknown";

  return (
    <section className="overview-section" aria-labelledby="overview-health-title">
      <div className="overview-section-heading">
        <h2 id="overview-health-title">身体状态</h2>
        <div className="overview-health-actions">
          {band_updated_utc_ms !== null && <span>手环 · 最近记录 <time dateTime={new Date(band_updated_utc_ms).toISOString()}>
            {measurementTime(band_updated_utc_ms, date, clock)}</time></span>}
          <button type="button" className="journal-text-button" onClick={onOpen}>
            查看身体记录 <ArrowRight size={14} />
          </button>
        </div>
      </div>
      <dl className="overview-health-grid">
        <div className="overview-card overview-health-card">
          <dt>最近心率</dt>
          <dd className="overview-metric-value">{hr_latest === null ? "—" : <>{digits.format(hr_latest)}<small>次/分</small></>}</dd>
          {hr_latest !== null && hr_latest_utc_ms !== null && <dd className="overview-metric-detail">
            <time dateTime={new Date(hr_latest_utc_ms).toISOString()}>{measurementTime(hr_latest_utc_ms, date, clock)}</time> 采样</dd>}
        </div>
        <div className="overview-card overview-health-card">
          <dt>{isToday ? "今日步数" : "当日步数"}</dt>
          <dd className="overview-metric-value">{hasSteps ? <>{digits.format(health.steps)}<small>步</small></> : "—"}</dd>
          {coverage > 0 && <dd className="overview-metric-detail">{coverage} 个时段有记录</dd>}
        </div>
        <div className="overview-card overview-health-card">
          <dt>上次睡眠</dt>
          <dd className="overview-metric-value">{sleep ? compactSleepDuration(sleep.duration_min) : "—"}</dd>
          {sleep && <dd className="overview-metric-detail">
            {measurementTime(sleep.start_utc_ms, date, clock)} – {measurementTime(sleep.end_utc_ms, date, clock)} · 实睡</dd>}
        </div>
        <div className="overview-card overview-health-card">
          <dt>醒睡状态</dt>
          <dd className="overview-metric-value">{awake === "awake" ? "醒着" : awake === "asleep" ? "睡眠中" : "—"}</dd>
          {isToday && <dd className="overview-metric-detail">{awake === "unknown" ? "暂无法判断" : "根据已有记录判断"}</dd>}
        </div>
      </dl>
      <dl className="overview-card overview-health-secondary" aria-label="血氧和压力">
        <div>
          <dt>最近血氧</dt><dd><strong>{spo2_latest === null ? "—" : `${spo2_latest}%`}</strong></dd>
          {spo2_latest !== null && spo2_utc_ms !== null && <dd className="overview-metric-detail">
            <time dateTime={new Date(spo2_utc_ms).toISOString()}>{measurementTime(spo2_utc_ms, date, clock)}</time> 采样</dd>}
        </div>
        <div><dt>压力指数</dt><dd><strong>{stress_latest ?? "—"}</strong></dd></div>
      </dl>
    </section>
  );
}

export function JournalOverview({
  bundle,
  retentionDays,
  clock,
  today,
  deviceId,
  cloudSnapshotStale,
  dateControls,
  onDevice,
  onTimeline,
  onHealth,
  onData,
}: {
  bundle: JournalBundle;
  retentionDays: number;
  clock: Intl.DateTimeFormat;
  today: string;
  deviceId: string;
  cloudSnapshotStale: boolean;
  dateControls: ReactNode;
  onDevice: (id: string) => void;
  onTimeline: (id: string) => void;
  onHealth: () => void;
  onData: () => void;
}) {
  const { day: selectedDay, overview, source } = bundle;
  const deviceFilter = useRef<HTMLSelectElement>(null);
  const stats = overview.stats;
  const activityDevices = overview.devices.filter(isActivityDevice);
  const onlineCount = activityDevices.filter((d) => d.online).length;
  const selectableDevices = selectedDay.devices.filter(isActivityDevice);
  const lanes = selectedDay.swimlanes.filter((lane) => isActivityDevice(lane) && (!deviceId || lane.device_id === deviceId));
  const items = lanes.flatMap((lane) => lane.segments);
  const entries = journalEntries(items, lanes).filter((entry) => entry.kind !== "idle");
  const visibleEntries = entries.slice(0, previewLimit);
  const applications = appBreakdown(items).slice(0, previewLimit);
  const history = stats.span_days > 0 ? slashDateNoPad(stats.first_date) : null;
  const local = source === "local";
  const storageValue = local ? (retentionDays > 0 ? `${retentionDays} 天` : "长期保留") : history ?? "—";
  const storageDetail = history ? `现存记录始于 ${history}` : "暂无保存记录";

  return (
    <>
      <section className="overview-summary" aria-label="数据概览">
        <div>
          <span>{cloudSnapshotStale ? "上次读取时在线" : "此刻在线"}</span>
          <strong>
            {onlineCount}
            <small>台</small>
          </strong>
          <p>已连接 {activityDevices.length} 台设备</p>
        </div>
        <div>
          <span>所选日期 · 使用时长</span>
          <strong>{durationLabel(stats.day_total_ms)}</strong>
          <p>{stats.overlap_note ? "各设备累计，可能存在重叠" : "设备应用活跃时长"}</p>
        </div>
        <button type="button" onClick={onData}>
          <span>数据保存 <ArrowRight size={13} aria-hidden="true" /></span>
          <strong>{storageValue}</strong>
          <p>{local ? storageDetail : history ? "现有记录起始日期" : storageDetail}</p>
        </button>
      </section>

      <DeviceCards devices={activityDevices} now={overview.generated_utc_ms}
        selectedId={deviceId} onSelect={(id) => {
          onDevice(id);
          deviceFilter.current?.focus();
        }} />
      <HealthCards health={selectedDay.health} clock={clock}
        isToday={selectedDay.date === today} onOpen={onHealth} />

      <div className="overview-detail-grid overview-section">
        <section aria-labelledby="overview-activities-title">
          <header className="overview-section-heading">
            <h2 id="overview-activities-title">活动时间线</h2>
            <span aria-live="polite">{digits.format(entries.length)} 条</span>
          </header>
          <div className="overview-card overview-activity-card">
            <div className="overview-activity-tools">
              {dateControls}
              <select ref={deviceFilter} aria-label="筛选设备" value={deviceId} onChange={(event) => onDevice(event.target.value)}>
                <option value="">全部设备</option>
                {selectableDevices.map((device) => (
                  <option key={device.device_id} value={device.device_id}>
                    {deviceDisplayName(device.device_id, device.name)}
                  </option>
                ))}
              </select>
            </div>
            {visibleEntries.length ? (
              <ol className="overview-activity-list">
                {visibleEntries.map((entry) => (
                  <li key={entry.id}>
                    <time>{clock.format(entry.start)}</time>
                    <div>
                      <strong title={entry.name}>{entry.name}</strong>
                      <span title={entry.device}>{entry.device}</span>
                    </div>
                    <span className="overview-entry-duration">
                      {entry.kind === "point" ? "单次记录" : durationLabel(entry.end - entry.start)}
                    </span>
                  </li>
                ))}
              </ol>
            ) : <p className="overview-empty">所选范围暂无活动记录</p>}
            <button type="button" className="journal-text-button overview-open-timeline" onClick={() => onTimeline(deviceId)}>
              {deviceId ? "查看设备时间线" : "查看完整时间线"} <ArrowRight size={14} aria-hidden="true" />
            </button>
          </div>
        </section>
        <section aria-labelledby="overview-apps-title">
          <header className="overview-section-heading">
            <h2 id="overview-apps-title">时间花在哪里</h2>
            <span>所选日期</span>
          </header>
          <div className="overview-card overview-breakdown">
            {applications.length ? (
              <ul>
                {applications.map((app) => (
                  <li key={app.app_name}>
                    <div>
                      <span title={app.app_name}>{app.app_name}</span>
                      <strong>{durationLabel(app.duration_ms)}</strong>
                    </div>
                    <progress value={app.duration_ms} max={applications[0].duration_ms} aria-label={app.app_name} />
                  </li>
                ))}
              </ul>
            ) : <p className="overview-empty">所选范围暂无使用时长</p>}
          </div>
        </section>
      </div>
    </>
  );
}

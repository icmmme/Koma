import { useEffect, useMemo, useState, type FormEvent, type KeyboardEvent } from "react";
import {
  Activity, ArrowDownToLine, CalendarDays, ChevronLeft, ChevronRight,
  Clock3, HeartPulse, Laptop, MapPin, Menu, Monitor, Moon, Smartphone, Tablet, X,
} from "lucide-react";
import type { AppSnapshot, PrivacySettingsDto } from "../types/ledger";
import type { HealthSummaryDto, MonitorDayDto } from "../types/monitor";
import { bridge } from "../api/bridge";
import { fetchMonitorBundle, loadSavedCloudUrl, saveCloudUrl } from "../api/monitor";
import { isTauriRuntime } from "../api/tauri";
import { shiftIsoDate } from "../v4/format";
import { BrowserVisits } from "./BrowserVisits";
import { JournalDataPanel } from "./JournalDataPanel";
import { JournalHealth } from "./JournalHealth";
import { JournalOverview } from "./JournalOverview";
import {
  appBreakdown, dateInZone, demoJournal, deviceDisplayName, durationLabel, hourLabel, hours, hourlyStepCounts, isActivityDevice, journalClock, journalEntries,
  localJournal, measurementTime, timelineScale, usableSteps, type JournalBundle, type JournalEntry,
} from "./model";
import "./journal.css";

export type JournalSection = "monitor" | "devices" | "health" | "data";
type Clock = Intl.DateTimeFormat;
const number = new Intl.NumberFormat("zh-CN");

export function isJournalSection(nav: string): nav is JournalSection {
  return nav === "monitor" || nav === "devices" || nav === "health" || nav === "data";
}

function DeviceIcon({ platform, size = 16 }: { platform: string; size?: number }) {
  if (/tablet|平板|ipad/i.test(platform)) return <Tablet size={size} />;
  if (/phone|ios|android/i.test(platform)) return <Smartphone size={size} />;
  if (/mac|laptop/i.test(platform)) return <Laptop size={size} />;
  return <Monitor size={size} />;
}

function rangeLabel(hour: number) {
  return `${hourLabel(hour)} – ${hourLabel(hour + 1)}`;
}

const coordinateLabel = /^[+-]?\d{1,3}(?:[.,]\d+)?\s*[,，]\s*[+-]?\d{1,3}(?:[.,]\d+)?$/;

function LocationNotes({ day, hour, deviceId, clock, scale }: {
  day: MonitorDayDto; hour: number | null; deviceId: string; clock: Clock;
  scale: (timestamp: number) => number;
}) {
  const locations = day.location_redacted ? [] : day.locations.filter((location) =>
    (!deviceId || location.device_id === deviceId) && (hour === null || Math.floor(scale(location.utc_ms)) === hour));
  const deviceNames = new Map(day.devices.map((device) => [device.device_id, deviceDisplayName(device.device_id, device.name)]));
  return (
    <section className="journal-location" aria-labelledby="journal-location-title">
      <h3 id="journal-location-title"><MapPin size={17} /> 位置记录</h3>
      {day.location_redacted ? <p>公开视图已隐藏位置。可在桌面端查看。</p>
        : locations.length === 0 ? <p>{hour === null ? "当天没有定位记录" : "该时段没有定位记录"}</p>
        : <ul>{locations.map((location) => {
          const rawPlace = location.place_name.trim();
          const coordinateOnly = coordinateLabel.test(rawPlace);
          const place = coordinateOnly ? "" : rawPlace;
          const area = location.redacted_area.trim();
          const coordinates = location.lat !== null && location.lng !== null
            ? `${location.lat.toFixed(5)}, ${location.lng.toFixed(5)}` : coordinateOnly ? rawPlace : null;
          const device = deviceNames.get(location.device_id);
          const hasDetails = Boolean(device || coordinates || location.accuracy_m !== null);
          const label = <span className="journal-location-label">
            <strong>{place || area || "未识别地点"}</strong>
            {place && area && place !== area && <span>{area}</span>}
          </span>;
          return (
            <li key={location.id}>
              <time dateTime={new Date(location.utc_ms).toISOString()}>{clock.format(location.utc_ms)}</time>
              {hasDetails ? <details>
                <summary>{label}<ChevronRight size={14} aria-hidden="true" /></summary>
                <dl>
                  {device && <div><dt>设备</dt><dd>{device}</dd></div>}
                  {location.accuracy_m !== null && <div><dt>定位精度</dt><dd>约 {Math.round(location.accuracy_m)} 米</dd></div>}
                  {coordinates && <div><dt>经纬度</dt><dd><code>{coordinates}</code></dd></div>}
                </dl>
              </details> : label}
            </li>
          );
        })}</ul>}
    </section>
  );
}

export function DateControls({ date, today, change, compact = false }: {
  date: string; today: string; change: (date: string | null) => void; compact?: boolean;
}) {
  return (
    <div className="journal-dates" aria-label="日期切换">
      {!compact && <button type="button" aria-label="前一天" onClick={() => change(shiftIsoDate(date, -1))}>
        <ChevronLeft size={17} />
      </button>}
      <label className="journal-date-picker">
        <CalendarDays size={15} aria-hidden="true" />
        <time dateTime={date}>{date.replaceAll("-", "/")}</time>
        <input type="date" aria-label="选择日期" value={date} max={today} onInput={(event) => {
          const value = event.currentTarget.value;
          if (value && value <= today) change(value === today ? null : value);
        }} />
      </label>
      {!compact && <button type="button" aria-label="后一天" disabled={date >= today} onClick={() => {
        const next = shiftIsoDate(date, 1);
        change(next === today ? null : next);
      }}>
        <ChevronRight size={17} />
      </button>}
      <button type="button" className="journal-today" disabled={date === today} onClick={() => change(null)}>今天</button>
    </div>
  );
}

export function DeviceTimeline({ day, hour, deviceId, onHour, onDevice, onReset, scale }: {
  day: MonitorDayDto; hour: number | null; deviceId: string;
  onHour: (hour: number | null) => void; onDevice: (device: string) => void; onReset: () => void;
  scale: (timestamp: number) => number;
}) {
  const recordableLanes = day.swimlanes.filter(isActivityDevice);
  const withRecords = recordableLanes.filter((lane) => lane.segments.length || lane.point_events.length).length;
  const matchedDevice = day.devices.filter(isActivityDevice).find((device) => device.device_id === deviceId);
  const deviceName = matchedDevice ? deviceDisplayName(matchedDevice.device_id, matchedDevice.name) : undefined;
  const filters = [deviceName, hour === null ? null : rangeLabel(hour)].filter(Boolean);
  const [focusHour, setFocusHour] = useState(hour ?? 0);

  function moveHourFocus(event: KeyboardEvent<HTMLButtonElement>, value: number) {
    let next: number;
    switch (event.key) {
      case "ArrowLeft": next = Math.max(0, value - 1); break;
      case "ArrowRight": next = Math.min(23, value + 1); break;
      case "Home": next = 0; break;
      case "End": next = 23; break;
      default: return;
    }
    event.preventDefault();
    const target = event.currentTarget.parentElement?.querySelector<HTMLButtonElement>(`[data-hour="${next}"]`);
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  return (
    <section className="journal-timeline" aria-labelledby="journal-timeline-title">
      <div className="journal-timeline-head">
        <div>
          <h2 id="journal-timeline-title"><Activity size={19} /> 设备活动</h2>
          <p>{withRecords ? `${withRecords} 台设备有记录` : recordableLanes.length ? "当天没有设备活动" : "暂无已连接设备"}</p>
        </div>
        <div className="journal-legend" aria-label="记录类型">
          <span><i className="legend-active" />使用</span>
          <span><i className="legend-idle" />空闲</span>
          <span><i className="legend-point" />单次记录</span>
        </div>
      </div>
      {recordableLanes.length > 0 && (
        <div className="journal-axis-scroll">
          <div className="journal-axis">
            <div className="journal-axis-body">
              <div className="journal-axis-labels">
                <span>设备</span>
                {recordableLanes.map((lane) => {
                  const laneName = deviceDisplayName(lane.device_id, lane.name);
                  return (
                  <button type="button" key={lane.device_id} aria-pressed={lane.device_id === deviceId}
                    onClick={() => onDevice(lane.device_id === deviceId ? "" : lane.device_id)}>
                    <span className="journal-device-icon" aria-hidden="true"><DeviceIcon platform={lane.platform} /></span>
                    <span title={laneName}>{laneName}</span>
                  </button>
                  );
                })}
              </div>
              <div className="journal-lanes">
                <div className="journal-axis-major">
                  {[0, 6, 12, 18, 24].map((value) => (
                    <span key={value} style={{ left: `${value / 24 * 100}%` }}>{hourLabel(value)}</span>
                  ))}
                </div>
                {recordableLanes.map((lane) => (
                  <div key={lane.device_id} aria-hidden="true"
                    className={`journal-lane ${deviceId && deviceId !== lane.device_id ? "journal-lane-muted" : ""}`}>
                    {lane.segments.map((segment) => {
                      const start = scale(segment.start_utc_ms);
                      const end = scale(segment.end_utc_ms);
                      if (start >= 24 || (end <= 0 && segment.duration_ms > 0)) return null;
                      return <i key={segment.id} className={segment.is_idle ? "lane-idle" : "lane-active"}
                        style={{ left: `${start / 24 * 100}%`, width: `${Math.max(0, end - start) / 24 * 100}%` }} />;
                    })}
                    {lane.point_events.map((event) => (
                      <i key={event.id} className="lane-point" style={{ left: `${scale(event.utc_ms) / 24 * 100}%` }} />
                    ))}
                  </div>
                ))}
                <div className="journal-hour-hit" role="group" aria-label="按小时查看，左右方向键移动">
                  {hours.map((value) => (
                    <button type="button" key={value} data-hour={value} aria-pressed={hour === value}
                      aria-label={rangeLabel(value)}
                      title={hour === value ? `${rangeLabel(value)} · 再次点选取消` : rangeLabel(value)}
                      tabIndex={focusHour === value ? 0 : -1}
                      onFocus={() => setFocusHour(value)}
                      onKeyDown={(event) => moveHourFocus(event, value)}
                      onClick={() => onHour(hour === value ? null : value)}>
                      <span>{String(value).padStart(2, "0")}</span>
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
      {recordableLanes.length > 0 && (
        <div className="journal-timeline-foot">
          <p role="status">
            <Clock3 size={14} />
            {filters.length > 0 ? (
              <span title={filters.join(" · ")}>{filters.join(" · ")}</span>
            ) : (
              <><span className="journal-axis-hint">点选时段查看明细</span><span className="journal-axis-hint-mobile">左右滑动看全天，点选时段查看明细</span></>
            )}
          </p>
          {filters.length > 0 && <button type="button" onClick={onReset}><X size={14} /> 清除筛选</button>}
        </div>
      )}
    </section>
  );
}

export function Records({ day, hour, deviceId, chooseDevice, clock, scale, exportRecords }: {
  day: MonitorDayDto; hour: number | null; deviceId: string; chooseDevice: (id: string) => void;
  clock: Clock; scale: (timestamp: number) => number; exportRecords: (entries: JournalEntry[]) => void;
}) {
  const lanes = day.swimlanes.filter((lane) => isActivityDevice(lane) && (!deviceId || lane.device_id === deviceId));
  const items = lanes.flatMap((lane) => lane.segments).filter((item) => {
    if (hour === null) return true;
    const start = scale(item.start_utc_ms);
    return start < hour + 1 && (start >= hour || scale(item.end_utc_ms) > hour);
  });
  const entries = journalEntries(items, lanes).filter((entry) =>
    hour === null || entry.kind !== "point" || Math.floor(scale(entry.start)) === hour);
  const breakdown = appBreakdown(hour === null ? items : items.map((item) => {
    const start = scale(item.start_utc_ms);
    const end = scale(item.end_utc_ms);
    const overlap = Math.max(0, Math.min(hour + 1, end) - Math.max(hour, start));
    const duration_ms = end > start ? item.duration_ms * overlap / (end - start) : item.duration_ms;
    return { ...item, duration_ms };
  }));
  const grouped = new Map<number, JournalEntry[]>();
  const [showIdle, setShowIdle] = useState(false);
  const scope = JSON.stringify([day.date, hour, deviceId]);
  const [page, setPage] = useState({ scope, limit: 18 });
  const limit = page.scope === scope ? page.limit : 18;
  const visibleEntries = entries.filter((entry) => showIdle || entry.kind !== "idle");
  const hasIdle = entries.some((entry) => entry.kind === "idle");
  const selectableDevices = day.devices.filter(isActivityDevice);
  const selectedObj = selectableDevices.find((device) => device.device_id === deviceId);
  const deviceName = selectedObj ? deviceDisplayName(selectedObj.device_id, selectedObj.name) : "全部设备";
  for (const entry of visibleEntries.slice(0, limit)) {
    const groupHour = hour ?? Math.min(23, Math.floor(scale(entry.start)));
    const group = grouped.get(groupHour) ?? [];
    group.push(entry);
    grouped.set(groupHour, group);
  }

  return (
    <section className="journal-records" aria-labelledby="journal-records-title">
      <div className="journal-section-head">
        <div className="journal-record-heading">
          <h2 id="journal-records-title">{hour === null ? "全天记录" : rangeLabel(hour)}</h2>
          <p>{deviceName} · {number.format(visibleEntries.length)} 条记录</p>
        </div>
        <button type="button" className="journal-text-button" disabled={!entries.length}
          title="导出所选日期、设备和时段的全部记录"
          onClick={() => exportRecords(entries)}><ArrowDownToLine size={15} /> 导出设备记录</button>
      </div>
      <div className="journal-record-grid">
        <div className="journal-apps">
          <div className="journal-subhead">
            <h3>应用记录</h3>
            <select aria-label="筛选设备" value={deviceId} onChange={(event) => chooseDevice(event.target.value)}>
              <option value="">全部设备</option>
              {selectableDevices.map((device) => <option key={device.device_id} value={device.device_id}>{deviceDisplayName(device.device_id, device.name)}</option>)}
            </select>
          </div>
          {(breakdown.length > 0 || hasIdle) && <div className="journal-record-controls">
            {breakdown.length > 0 && (
              <details className="journal-breakdown">
                <summary>
                  <ChevronRight size={14} aria-hidden="true" />
                  <span>应用使用时长</span>
                  <span className="journal-breakdown-count">{number.format(breakdown.length)} 个应用</span>
                </summary>
                <ol>{breakdown.map((app) => (
                  <li key={app.app_name}>
                    <span>{app.app_name}</span>
                    <strong>{durationLabel(app.duration_ms)}</strong>
                    <progress max={breakdown[0].duration_ms} value={app.duration_ms} aria-hidden="true" />
                  </li>
                ))}</ol>
              </details>
            )}
            {hasIdle && (
              <label className="journal-idle-toggle"><input type="checkbox" checked={showIdle}
                onChange={(event) => setShowIdle(event.target.checked)} /> 显示空闲</label>
            )}
          </div>}
          {!visibleEntries.length && (
            <p className="journal-empty journal-empty-records">
              {hasIdle ? "所选范围只有空闲记录" : "所选范围暂无应用活动"}
            </p>
          )}
          {[...grouped].map(([groupHour, group]) => (
            <div className="journal-record-group" key={groupHour}>
              <h4>{hourLabel(groupHour)}</h4>
              <ul>
                {group.map((entry) => (
                  <li key={entry.id}>
                    <time>{clock.format(entry.start)}</time>
                    <span className={`journal-app-icon entry-${entry.kind}`} aria-hidden="true">
                      {entry.kind === "point" ? <Activity size={15} /> : <DeviceIcon platform={entry.platform} size={15} />}
                    </span>
                    <div className="journal-entry-name">
                      <strong>{entry.name}</strong>
                      <span>{entry.device}{entry.detail ? ` · ${entry.detail}` : ""}</span>
                    </div>
                    <span className="journal-entry-end">{entry.kind === "point" ? "单次记录"
                      : entry.kind === "idle" ? `空闲 · ${durationLabel(entry.end - entry.start)}`
                      : `${clock.format(entry.end)} 结束`}</span>
                  </li>
                ))}
              </ul>
            </div>
          ))}
          {visibleEntries.length > limit && (
            <button type="button" className="journal-text-button journal-more" onClick={() => setPage({ scope, limit: limit + 18 })}>
              加载更多记录 <span>{limit} / {visibleEntries.length}</span>
            </button>
          )}
        </div>
        <div className="journal-notes">
          <LocationNotes day={day} hour={hour} deviceId={deviceId} clock={clock} scale={scale} />
          <HealthPanel health={day.health} clock={clock} />
        </div>
      </div>
    </section>
  );
}

function HealthPanel({ health, clock }: {
  health: HealthSummaryDto; clock: Clock;
}) {
  const hourly = hourlyStepCounts(health);
  const peak = Math.max(1, ...hourly.map((count) => count ?? 0));
  const hasSteps = usableSteps(health);
  const hasRange = health.hr_min !== null && health.hr_max !== null;
  const hasMetrics = hasSteps || health.hr_latest !== null || health.spo2_latest !== null || health.sleep !== null
    || hasRange || health.distance_m !== null;
  return (
    <section className="journal-health" aria-labelledby="journal-health-title">
      <div className="journal-note-heading">
        <h3 id="journal-health-title"><HeartPulse size={18} /> 身体记录</h3>
        <span>全天</span>
      </div>
      {!hasMetrics ? <p className="journal-empty">当天没有身体记录</p> : (
        <>
          <div className="journal-health-steps">
            <div><span>全天步数</span><strong>{hasSteps ? number.format(health.steps) : "—"}<small>{hasSteps ? "步" : ""}</small></strong></div>
            {hourly.some((count) => count !== undefined) && <div className="journal-spark" role="img" aria-label="全天每小时步数">
              <div aria-hidden="true">{hourly.map((count, index) => (
                <i key={index} style={{ height: `${(count ?? 0) / peak * 100}%` }} title={count === undefined ? undefined : `${hourLabel(index)} · ${count} 步`} />
              ))}</div>
              <span aria-hidden="true"><b>00</b><b>12</b><b>24</b></span>
            </div>}
          </div>
          <dl className="journal-health-metrics">
            <div><dt>心率</dt><dd>{hasRange
              ? `${health.hr_min}–${health.hr_max} 次/分` : health.hr_latest !== null ? `${health.hr_latest} 次/分` : "—"}</dd></div>
            <div><dt>最近血氧</dt><dd>{health.spo2_latest === null ? "—" : `${health.spo2_latest}%`}</dd></div>
            <div><dt>距离</dt><dd>{health.distance_m === null ? "—" : `${number.format(health.distance_m)} 米`}</dd></div>
          </dl>
          <div className="journal-sleep">
            <Moon size={16} />
            <div><span>睡眠时段</span>{health.sleep
              ? <><strong>{measurementTime(health.sleep.start_utc_ms, health.date, clock)} – {measurementTime(health.sleep.end_utc_ms, health.date, clock)}</strong><small>实睡 {durationLabel(health.sleep.duration_min * 60_000)}</small></>
              : <strong>暂无睡眠记录</strong>}</div>
          </div>
        </>
      )}
    </section>
  );
}

function csvCell(value: string) {
  const clean = /^[\s]*[=+@-]|^[\t\r]/.test(value) ? "'" + value : value;
  return '"' + clean.replace(/"/g, '""') + '"';
}

export function exportCsv(entries: JournalEntry[], date: string, clock: Clock) {
  const header = ["日期", "开始", "结束", "设备", "记录", "详情"];
  const rows = entries.map((entry) => [
    date, clock.format(entry.start), entry.kind === "point" ? "" : clock.format(entry.end),
    entry.device, entry.name, entry.detail,
  ]);
  const url = URL.createObjectURL(new Blob(["\uFEFF", [header, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n")],
    { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `koma-devices-${date}.csv`;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const sectionNames: Record<JournalSection, string> = {
  monitor: "时间线", devices: "概览", health: "身体状态", data: "数据保存",
};

export function JournalView({
  snapshot, section, selectedDate, onDate, onOpenMenu, navOpen, onNavigate,
  onSavePrivacy, onSaveApiKey, onTriggerCloudSyncNow, onOpenDataFolder, onToast,
}: {
  snapshot: AppSnapshot; section: JournalSection; selectedDate: string | null;
  onDate: (date: string | null) => void; onOpenMenu: () => void; navOpen: boolean;
  onNavigate: (section: JournalSection) => void;
  onSavePrivacy: (partial: Partial<PrivacySettingsDto>) => Promise<void>;
  onSaveApiKey: (kind: "text" | "vision" | "cloud_sync", apiKey: string) => Promise<void>;
  onTriggerCloudSyncNow: () => Promise<{ ok: boolean; synced_segments: number; message: string }>;
  onOpenDataFolder: () => void;
  onToast: (msg: string) => void;
}) {
  const desktop = isTauriRuntime();
  const [readKey, setReadKey] = useState("");
  const [configuredOrigin, setConfiguredOrigin] = useState(loadSavedCloudUrl);
  const desktopCloudUrl = desktop ? snapshot.settings.cloud_sync_url?.trim().replace(/\/+$/, "") ?? "" : "";
  const desktopHasPrivateCloud = Boolean(
    desktop && snapshot.settings.cloud_sync_enabled && desktopCloudUrl && snapshot.settings.has_cloud_sync_token
  );
  const origin = desktopHasPrivateCloud ? desktopCloudUrl : configuredOrigin || desktopCloudUrl || "";
  const [request, setRequest] = useState<{
    date: string | null; origin: string; desktopAuth: boolean; attempt: number; bundle: JournalBundle | null; error: string;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [pollTick, setPollTick] = useState(0);
  const [hour, setHour] = useState<number | null>(null);
  const [deviceId, setDeviceId] = useState("");

  useEffect(() => {
    if (!origin) return;
    const timer = window.setInterval(() => setPollTick((n) => n + 1), 60_000);
    const onVisible = () => {
      if (document.visibilityState === "visible") setPollTick((n) => n + 1);
    };
    window.addEventListener("focus", onVisible);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", onVisible);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [origin]);

  useEffect(() => {
    if (!origin) return;
    const abort = new AbortController();
    function recordFailure(message: string) {
      setRequest((prev) => {
        const lastBundle = prev?.date === selectedDate && prev.origin === origin
          && prev.desktopAuth === desktopHasPrivateCloud ? prev.bundle : null;
        return { date: selectedDate, origin, desktopAuth: desktopHasPrivateCloud, attempt, bundle: lastBundle, error: message };
      });
    }
    const timeout = window.setTimeout(() => {
      abort.abort();
      recordFailure("云端读取超时");
    }, 20_000);
    const loadPromise = desktopHasPrivateCloud
      ? bridge.fetchCloudMonitorBundle(selectedDate)
      : fetchMonitorBundle({
          cloudUrl: origin, dateIso: selectedDate, deviceId: null,
          mode: readKey ? "private" : "public", privateToken: readKey, signal: abort.signal,
        });
    void loadPromise.then((bundle) => {
      if (abort.signal.aborted) return;
      if (!bundle) {
        recordFailure("监测服务未返回记录");
        return;
      }
      setRequest({ date: selectedDate, origin, desktopAuth: desktopHasPrivateCloud, attempt, bundle, error: "" });
    }).catch((error: unknown) => {
      if (abort.signal.aborted) return;
      const message = error instanceof TypeError ? "无法连接监测服务"
        : error instanceof Error ? error.message : "监测服务暂时无法读取";
      recordFailure(message);
    }).finally(() => window.clearTimeout(timeout));
    return () => {
      abort.abort();
      window.clearTimeout(timeout);
    };
  }, [origin, readKey, desktopHasPrivateCloud, selectedDate, attempt, pollTick]);

  const currentRequest = request?.date === selectedDate && request.origin === origin
    && request.desktopAuth === desktopHasPrivateCloud && (request.attempt === attempt || Boolean(request.bundle))
    ? request
    : null;
  const timeZone = currentRequest?.bundle?.day.tz || (desktop ? Intl.DateTimeFormat().resolvedOptions().timeZone : "Asia/Shanghai");
  const today = dateInZone(Date.now(), timeZone);
  const date = selectedDate ?? currentRequest?.bundle?.day.date ?? today;
  const localBundle = useMemo(() => {
    if (!desktop && origin) return null;
    return desktop ? localJournal(snapshot, date) : demoJournal(date);
  }, [origin, desktop, snapshot, date]);
  const bundle = currentRequest?.bundle ?? localBundle;
  const clock = useMemo(() => journalClock(timeZone), [timeZone]);
  const scale = useMemo(() => timelineScale(date, timeZone), [date, timeZone]);
  const dateAtNoon = new Date(date + "T12:00:00Z");
  const weekday = new Intl.DateTimeFormat("zh-CN", { weekday: "long", timeZone: "UTC" }).format(dateAtNoon);
  const [, month, day] = date.split("-").map(Number);
  const stats = bundle?.overview.stats;
  const validDevice = bundle?.day.devices.filter(isActivityDevice).some((device) => device.device_id === deviceId) ? deviceId : "";

  function changeDate(next: string | null) {
    setHour(null);
    onDate(next);
  }

  function openTimeline(id: string) {
    setDeviceId(id);
    setHour(null);
    onNavigate("monitor");
  }

  function clearFilters() {
    setDeviceId("");
    setHour(null);
  }

  function configureService(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const input = new FormData(event.currentTarget).get("origin");
    if (typeof input !== "string") return;
    const url = input.trim().replace(/\/+$/, "");
    const token = String(new FormData(event.currentTarget).get("readKey") || "").trim();
    setRequest(null);
    setReadKey(url ? token : "");
    setAttempt(n => n + 1);
    event.currentTarget.reset();
    saveCloudUrl(url);
    setConfiguredOrigin(url);
  }

  const loadError = currentRequest?.error;
  const retrying = currentRequest !== null && currentRequest.attempt !== attempt;
  const sourceLabel = currentRequest?.bundle ? "云端记录"
    : desktop ? "本机记录" : origin ? "云端记录" : "示例数据";
  const loadTitle = !loadError ? "正在读取云端记录…"
    : currentRequest?.bundle ? "云端暂不可用，正在显示上次读取的记录"
    : bundle ? "云端暂不可用，正在显示本机记录" : "暂时无法读取云端记录";

  return (
    <div className={section === "devices" ? "journal journal-overview" : "journal"}>
      <div className={section === "devices" ? "journal-topline journal-topline-overview" : "journal-topline"}>
        <button type="button" className="menu-btn" aria-label="打开导航" aria-expanded={navOpen} onClick={onOpenMenu}><Menu size={18} /></button>
        {section === "devices" ? <h1>{sectionNames[section]}</h1> : <span>{sectionNames[section]}</span>}
        <span className="journal-source" data-source={bundle?.source ?? "live"}><i aria-hidden="true" />{sourceLabel}</span>
        {section === "devices" && !bundle && <DateControls date={date} today={today} change={changeDate} compact />}
      </div>
      {section !== "devices" && <header className="journal-head">
        <div>
          <h1>{section === "monitor" ? <time dateTime={date}>{month}<span>月</span>{day}<span>日</span></time> : sectionNames[section]}</h1>
          <p>{date.slice(0, 4)} 年 <span>·</span> {section === "monitor" ? weekday : `${month} 月 ${day} 日 · ${weekday}`}</p>
        </div>
        <DateControls date={date} today={today} change={changeDate} />
      </header>}

      {origin && (!bundle || loadError) && (
        <div className={`journal-load ${loadError ? "journal-load-warning" : ""}`}>
          <div role="status">
            <strong>{retrying ? "正在重试，当前记录仍可查看" : loadTitle}</strong>
            {loadError && !retrying && <span>{loadError}</span>}
          </div>
          {loadError && <button type="button" className="journal-text-button" disabled={retrying}
            onClick={() => setAttempt((value) => value + 1)}>重试</button>}
        </div>
      )}

      {section === "devices" && bundle && (
        <JournalOverview bundle={bundle} retentionDays={snapshot.settings.retention_days} clock={clock}
          today={today} deviceId={validDevice} cloudSnapshotStale={Boolean(loadError && currentRequest?.bundle)}
          dateControls={<DateControls date={date} today={today} change={changeDate} compact />}
          onDevice={setDeviceId} onTimeline={openTimeline}
          onHealth={() => onNavigate("health")} onData={() => onNavigate("data")} />
      )}
      {section === "monitor" && bundle && (
        <>
          <DeviceTimeline key={date} day={bundle.day} hour={hour} deviceId={validDevice} onHour={setHour}
            onDevice={setDeviceId} onReset={clearFilters} scale={scale} />
          <BrowserVisits day={bundle.day} deviceId={validDevice} hour={hour} clock={clock} />
          <Records day={bundle.day} hour={hour} deviceId={validDevice}
            chooseDevice={setDeviceId} clock={clock} scale={scale} exportRecords={(entries) => exportCsv(entries, date, clock)} />
        </>
      )}
      {section === "health" && bundle && <JournalHealth health={bundle.day.health} clock={clock} />}
      {section === "data" && (
        <JournalDataPanel
          snapshot={snapshot}
          stats={stats}
          source={bundle?.source}
          origin={origin}
          usesSyncOrigin={desktopHasPrivateCloud}
          onSaveOrigin={configureService}
          onSavePrivacy={onSavePrivacy}
          onSaveApiKey={onSaveApiKey}
          onTriggerCloudSyncNow={onTriggerCloudSyncNow}
          onOpenDataFolder={onOpenDataFolder}
          onToast={onToast}
        />
      )}
    </div>
  );
}

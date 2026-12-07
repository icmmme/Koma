import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import {
  Activity,
  BatteryCharging,
  ChevronLeft,
  ChevronRight,
  Clock,
  Footprints,
  Lock,
  MapPin,
  Monitor,
  Moon,
  RefreshCw,
  Shield,
  Smartphone,
  Sun,
  Unlock,
  Watch,
  X,
} from "lucide-react";
import {
  fetchMonitorBundle,
  loadSavedCloudUrl,
  loadSavedPrivateToken,
  loadSavedViewMode,
  saveCloudUrl,
  savePrivateToken,
  saveViewMode,
} from "../api/monitor";
import type { MonitorBundle, MonitorViewMode } from "../types/monitor";
import { fmtClock, fmtDuration, formatCnDate, shiftIsoDate, todayIsoDate } from "./format";

interface MonitorHubViewProps {
  defaultCloudUrl?: string;
  onOpenMenu: () => void;
  navOpen: boolean;
  onToast: (msg: string, undo?: (() => void) | null) => void;
}

function fmtMinutesDuration(totalMin: number): string {
  const m = Math.max(0, Math.round(totalMin));
  const h = Math.floor(m / 60);
  const rem = m % 60;
  if (h <= 0) return `${rem}m`;
  if (rem === 0) return `${h}h`;
  return `${h}h ${rem}m`;
}

function fmtRelativeSeen(utcMs: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - utcMs) / 1000));
  if (diffSec < 60) return "刚刚在线";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins} 分钟前`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs} 小时前`;
  return fmtClock(utcMs);
}

function localDayBounds(dateIso: string): { startMs: number; endMs: number } {
  const [y, m, d] = dateIso.split("-").map(Number);
  const start = new Date(y || 2026, (m || 1) - 1, d || 1, 0, 0, 0, 0).getTime();
  return { startMs: start, endMs: start + 86_400_000 };
}

export function MonitorHubView({
  defaultCloudUrl,
  onOpenMenu,
  navOpen,
  onToast,
}: MonitorHubViewProps) {
  const [dateIso, setDateIso] = useState<string>(() => todayIsoDate());
  const [viewMode, setViewMode] = useState<MonitorViewMode>(() => loadSavedViewMode());
  const [selectedDeviceId, setSelectedDeviceId] = useState<string | null>(null);
  const [selectedHour, setSelectedHour] = useState<number | null>(null);
  const [showAppsBreakdown, setShowAppsBreakdown] = useState<boolean>(true);
  const [bundle, setBundle] = useState<MonitorBundle | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [errorMsg, setErrorMsg] = useState<string>("");

  const [cloudUrl, setCloudUrl] = useState<string>(
    () => loadSavedCloudUrl() || defaultCloudUrl?.trim().replace(/\/+$/, "") || ""
  );
  const [privateToken, setPrivateToken] = useState<string>(() => loadSavedPrivateToken());
  const [connectModalOpen, setConnectModalOpen] = useState<boolean>(false);
  const [draftUrl, setDraftUrl] = useState<string>(cloudUrl);
  const [draftToken, setDraftToken] = useState<string>(privateToken);

  useEffect(() => {
    if (!cloudUrl && defaultCloudUrl?.trim()) {
      setCloudUrl(defaultCloudUrl.trim().replace(/\/+$/, ""));
    }
  }, [defaultCloudUrl, cloudUrl]);

  const loadData = useCallback(
    async (
      targetDate = dateIso,
      targetMode = viewMode,
      targetDevice = selectedDeviceId,
      targetUrl = cloudUrl,
      targetToken = privateToken
    ) => {
      setLoading(true);
      setErrorMsg("");
      try {
        const res = await fetchMonitorBundle({
          dateIso: targetDate,
          mode: targetMode,
          deviceId: targetDevice,
          cloudUrl: targetUrl,
          privateToken: targetToken,
        });
        setBundle(res);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "加载监控数据失败";
        setErrorMsg(msg);
        if (targetMode === "private" && msg.includes("Token")) {
          setConnectModalOpen(true);
        }
      } finally {
        setLoading(false);
      }
    },
    [dateIso, viewMode, selectedDeviceId, cloudUrl, privateToken]
  );

  useEffect(() => {
    void loadData();
  }, [loadData]);

  useEffect(() => {
    setSelectedHour(null);
  }, [dateIso, selectedDeviceId]);

  const handleToggleViewMode = () => {
    if (viewMode === "private") {
      saveViewMode("public");
      setViewMode("public");
      onToast("已切换至公开只读脱敏视图", null);
      return;
    }
    if (cloudUrl && !privateToken) {
      setDraftUrl(cloudUrl);
      setDraftToken("");
      setConnectModalOpen(true);
      return;
    }
    saveViewMode("private");
    setViewMode("private");
    onToast("已进入私人完整视图", null);
  };

  const handleSaveConnectModal = (e: FormEvent) => {
    e.preventDefault();
    const nextUrl = draftUrl.trim().replace(/\/+$/, "");
    const nextToken = draftToken.trim();
    saveCloudUrl(nextUrl);
    savePrivateToken(nextToken);
    setCloudUrl(nextUrl);
    setPrivateToken(nextToken);

    const nextMode: MonitorViewMode = nextToken || !nextUrl ? "private" : viewMode;
    saveViewMode(nextMode);
    setViewMode(nextMode);
    setConnectModalOpen(false);
    void loadData(dateIso, nextMode, selectedDeviceId, nextUrl, nextToken);
    onToast(nextUrl ? "已更新云端监控连接配置" : "已切换为本地演示数据预览", null);
  };

  const overview = bundle?.overview ?? null;
  const day = bundle?.day ?? null;
  const health = day?.health ?? overview?.health ?? null;
  const dateInfo = formatCnDate(dateIso);
  const { startMs: dayStartMs, endMs: dayEndMs } = useMemo(() => localDayBounds(dateIso), [dateIso]);

  const filteredHourlyGroups = useMemo(() => {
    if (!day) return [];
    if (selectedHour === null) return day.hourly_activities;
    return day.hourly_activities.filter((g) => g.hour === selectedHour);
  }, [day, selectedHour]);

  const hrSparklinePath = useMemo(() => {
    const pts = health?.hr_buckets ?? [];
    if (pts.length === 0) return "";
    const minVal = Math.min(...pts.map((p) => p.avg_bpm), 50);
    const maxVal = Math.max(...pts.map((p) => p.avg_bpm), minVal + 20);
    return pts
      .map((p, idx) => {
        const x = pts.length === 1 ? 50 : (idx / (pts.length - 1)) * 180;
        const y = 40 - ((p.avg_bpm - minVal) / Math.max(1, maxVal - minVal)) * 32;
        return `${idx === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(" ");
  }, [health?.hr_buckets]);

  const hourlyStepsBars = useMemo(() => {
    const map = health?.hourly_steps ?? {};
    const values = Array.from({ length: 24 }, (_, h) => map[String(h).padStart(2, "0")] ?? 0);
    const maxStep = Math.max(...values, 100);
    return values.map((v, hour) => ({ hour, count: v, pct: Math.round((v / maxStep) * 100) }));
  }, [health?.hourly_steps]);

  const isToday = dateIso === todayIsoDate();

  return (
    <div className="mh-root">
      {/* Header Row */}
      <div className="head-row">
        <div className="head-left">
          <button
            type="button"
            className="menu-btn"
            aria-label="打开导航"
            aria-expanded={navOpen}
            onClick={onOpenMenu}
          >
            ☰
          </button>
          <div>
            <div className="mh-date-head">
              <h1 className="mh-serif-title">{dateInfo.short}</h1>
              <span className="mh-weekday">{dateInfo.weekday}</span>
              <div className="date-nav" style={{ marginLeft: 4 }}>
                <button
                  type="button"
                  className="date-btn"
                  aria-label="前一天"
                  onClick={() => setDateIso((d) => shiftIsoDate(d, -1))}
                >
                  <ChevronLeft size={14} />
                </button>
                <button
                  type="button"
                  className="date-btn"
                  aria-label="回到今天"
                  disabled={isToday}
                  style={{ fontSize: 12, padding: "0 8px", width: "auto" }}
                  onClick={() => setDateIso(todayIsoDate())}
                >
                  今天
                </button>
                <button
                  type="button"
                  className="date-btn"
                  aria-label="后一天"
                  disabled={isToday}
                  onClick={() => setDateIso((d) => shiftIsoDate(d, 1))}
                >
                  <ChevronRight size={14} />
                </button>
              </div>
            </div>
            <div className="mh-subline">
              <span>
                {bundle?.source === "live"
                  ? `实时云端 (${cloudUrl})`
                  : "本地演示数据 · 连接 Cloudflare Worker 后自动切换为真实同步"}
              </span>
            </div>
          </div>
        </div>

        <div className="mh-head-actions">
          <button
            type="button"
            className={`act-btn ${viewMode === "private" ? "primary" : ""}`}
            onClick={handleToggleViewMode}
          >
            {viewMode === "private" ? <Unlock size={13} /> : <Lock size={13} />}
            <span>{viewMode === "private" ? "退出私人视图" : "进入私人视图"}</span>
          </button>
          <button
            type="button"
            className="act-btn"
            onClick={() => {
              setDraftUrl(cloudUrl);
              setDraftToken(privateToken);
              setConnectModalOpen(true);
            }}
          >
            <Shield size={13} />
            <span>连接设置</span>
          </button>
          <button
            type="button"
            className="icon-act-btn"
            aria-label="刷新监控数据"
            title="刷新"
            onClick={() => void loadData()}
          >
            <RefreshCw size={14} className={loading ? "mh-spin" : ""} />
          </button>
        </div>
      </div>

      {errorMsg ? (
        <div className="mh-alert">
          <span>{errorMsg}</span>
          <button
            type="button"
            className="act-btn quiet"
            onClick={() => {
              saveCloudUrl("");
              setCloudUrl("");
              setErrorMsg("");
            }}
          >
            切回演示预览
          </button>
        </div>
      ) : null}

      {/* 1. Overview KPI Strip */}
      <section className="mh-kpi-grid" aria-label="概览指标">
        <div className="mh-card mh-kpi-card">
          <div className="mh-kpi-label">此刻在线</div>
          <div className="mh-kpi-value">
            {overview?.stats.online_devices ?? 0}
            <span className="mh-kpi-unit"> / {overview?.stats.total_devices ?? 0} 台</span>
          </div>
          <div className="mh-kpi-sub">最近 5 分钟有活跃心跳</div>
        </div>

        <div className="mh-card mh-kpi-card">
          <div className="mh-kpi-label">{dateInfo.short} 多设备累计</div>
          <div className="mh-kpi-value">
            {overview ? fmtDuration(overview.stats.day_total_ms) : "—"}
          </div>
          <div className="mh-kpi-sub">跨设备并行使用时可能存在重叠</div>
        </div>

        <div className="mh-card mh-kpi-card">
          <div className="mh-kpi-label">数据跨度</div>
          <div className="mh-kpi-value">
            {overview?.stats.span_days ?? 0}
            <span className="mh-kpi-unit"> 天</span>
          </div>
          <div className="mh-kpi-sub">
            {overview ? `${overview.stats.first_date} 至 ${overview.stats.last_date}` : "—"}
          </div>
        </div>
      </section>

      {/* 2. Devices Grid */}
      <section className="mh-section">
        <div className="mh-section-head">
          <h2 className="mh-section-title">我的设备</h2>
          {selectedDeviceId ? (
            <button
              type="button"
              className="act-btn quiet"
              onClick={() => setSelectedDeviceId(null)}
            >
              查看全部设备
            </button>
          ) : (
            <span className="mh-section-hint">点击设备卡片可筛选下方泳道与记录</span>
          )}
        </div>

        <div className="mh-device-grid">
          {(overview?.devices ?? []).map((dev) => {
            const isSelected = selectedDeviceId === dev.device_id;
            const isWin = dev.platform.includes("win");
            return (
              <button
                key={dev.device_id}
                type="button"
                className={`mh-card mh-device-card ${isSelected ? "selected" : ""}`}
                onClick={() =>
                  setSelectedDeviceId((prev) => (prev === dev.device_id ? null : dev.device_id))
                }
              >
                <div className="mh-device-top">
                  <span className="mh-device-name-wrap">
                    <span className={`mh-online-dot ${dev.online ? "online" : "offline"}`} />
                    {isWin ? <Monitor size={14} /> : <Smartphone size={14} />}
                    <span className="mh-device-name">{dev.name}</span>
                  </span>
                  <span className="mh-battery">
                    {dev.is_charging ? <BatteryCharging size={13} /> : null}
                    <span>
                      {dev.battery_pct !== null ? `${dev.battery_pct}%` : dev.is_charging ? "接通电源" : "—"}
                    </span>
                  </span>
                </div>

                <div className="mh-device-app">
                  {dev.current_app || (dev.is_idle ? "空闲中" : "暂无活动")}
                </div>

                {viewMode === "private" && dev.current_title ? (
                  <div className="mh-device-title">{dev.current_title}</div>
                ) : (
                  <div className="mh-device-title muted">
                    {viewMode === "public" ? "公开视图已隐藏窗口标题" : fmtDuration(dev.today_duration_ms)}
                  </div>
                )}

                <div className="mh-device-foot">
                  <span>{dev.platform}</span>
                  <span>{fmtRelativeSeen(dev.last_seen_utc_ms)}</span>
                </div>
              </button>
            );
          })}
        </div>
      </section>

      {/* 3. Body & Health Status */}
      <section className="mh-section">
        <div className="mh-section-head">
          <h2 className="mh-section-title">身体状态</h2>
          <span className="mh-section-hint">华为手环 10 · {dateInfo.short}</span>
        </div>

        <div className="mh-health-grid">
          {/* Heart Rate */}
          <div className="mh-card mh-health-card">
            <div className="mh-health-top">
              <span className="mh-health-label">
                <Activity size={13} />
                <span>心率</span>
              </span>
              <span className="mh-health-badge">
                {health?.hr_resting ? `静息 ${health.hr_resting}` : "5 分钟桶"}
              </span>
            </div>
            <div className="mh-health-val">
              {health?.hr_latest ?? "—"}
              <span className="mh-kpi-unit"> bpm</span>
            </div>
            {hrSparklinePath ? (
              <svg className="mh-sparkline" viewBox="0 0 180 44" preserveAspectRatio="none">
                <path d={hrSparklinePath} fill="none" stroke="var(--coral)" strokeWidth="1.8" />
              </svg>
            ) : (
              <div className="mh-health-empty">暂无心率采样</div>
            )}
            <div className="mh-health-sub">
              {health?.hr_min != null && health?.hr_max != null
                ? `区间 ${health.hr_min}–${health.hr_max} · 均值 ${health.hr_avg ?? "—"} bpm`
                : "等待手环同步"}
            </div>
          </div>

          {/* Steps */}
          <div className="mh-card mh-health-card">
            <div className="mh-health-top">
              <span className="mh-health-label">
                <Footprints size={13} />
                <span>步数</span>
              </span>
              <span className="mh-health-badge">
                {health?.distance_m ? `${(health.distance_m / 1000).toFixed(1)} km` : "今日累计"}
              </span>
            </div>
            <div className="mh-health-val">
              {(health?.steps ?? 0).toLocaleString()}
              <span className="mh-kpi-unit"> 步</span>
            </div>
            <div className="mh-step-bars" aria-label="每小时步数柱图">
              {hourlyStepsBars.map((b) => (
                <div
                  key={b.hour}
                  className="mh-step-bar-col"
                  title={`${String(b.hour).padStart(2, "0")}:00 · ${b.count} 步`}
                >
                  <div
                    className="mh-step-bar-fill"
                    style={{ height: `${Math.max(b.count > 0 ? 12 : 4, b.pct)}%` }}
                  />
                </div>
              ))}
            </div>
            <div className="mh-health-sub">
              {health?.active_calories ? `活动消耗 ${Math.round(health.active_calories)} kcal` : "按天幂等累计"}
            </div>
          </div>

          {/* Sleep */}
          <div className="mh-card mh-health-card">
            <div className="mh-health-top">
              <span className="mh-health-label">
                <Moon size={13} />
                <span>睡眠</span>
              </span>
              <span className="mh-health-badge">
                {health?.sleep?.score ? `评分 ${health.sleep.score}` : "按醒来日"}
              </span>
            </div>
            <div className="mh-health-val">
              {health?.sleep ? fmtMinutesDuration(health.sleep.duration_min) : "—"}
            </div>
            {health?.sleep ? (
              <>
                <div className="mh-sleep-bar">
                  <span
                    className="mh-sleep-deep"
                    style={{ flex: Math.max(1, health.sleep.deep_min) }}
                    title={`深睡 ${health.sleep.deep_min} 分钟`}
                  />
                  <span
                    className="mh-sleep-light"
                    style={{ flex: Math.max(1, health.sleep.light_min) }}
                    title={`浅睡 ${health.sleep.light_min} 分钟`}
                  />
                  <span
                    className="mh-sleep-rem"
                    style={{ flex: Math.max(1, health.sleep.rem_min) }}
                    title={`REM ${health.sleep.rem_min} 分钟`}
                  />
                </div>
                <div className="mh-health-sub">
                  {fmtClock(health.sleep.start_utc_ms)} – {fmtClock(health.sleep.end_utc_ms)} · 深睡{" "}
                  {health.sleep.deep_min}m
                </div>
              </>
            ) : (
              <div className="mh-health-sub">暂无当日醒来睡眠记录</div>
            )}
          </div>

          {/* Awake / SpO2 / Band Battery */}
          <div className="mh-card mh-health-card">
            <div className="mh-health-top">
              <span className="mh-health-label">
                <Watch size={13} />
                <span>醒睡与手环</span>
              </span>
              <span className="mh-health-badge">
                {health?.band_battery_pct != null ? `电量 ${health.band_battery_pct}%` : "Huawei Band 10"}
              </span>
            </div>
            <div className="mh-health-val mh-awake-row">
              {health?.awake_status === "asleep" ? (
                <>
                  <Moon size={18} />
                  <span>睡眠中</span>
                </>
              ) : health?.awake_status === "awake" ? (
                <>
                  <Sun size={18} />
                  <span>醒着</span>
                </>
              ) : (
                <span>未知</span>
              )}
            </div>
            <div className="mh-health-meta-list">
              <div>
                <span>血氧 SpO2</span>
                <strong>{health?.spo2_latest != null ? `${health.spo2_latest}%` : "—"}</strong>
              </div>
              <div>
                <span>压力值</span>
                <strong>{health?.stress_latest != null ? health.stress_latest : "—"}</strong>
              </div>
            </div>
            <div className="mh-health-sub">
              {health?.band_updated_utc_ms
                ? `手环同步于 ${fmtClock(health.band_updated_utc_ms)}`
                : "等待 band-health-sync 上报"}
            </div>
          </div>
        </div>
      </section>

      {/* 4. 24-Hour Multi-Device Swimlane */}
      <section className="mh-section">
        <div className="mh-section-head">
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <h2 className="mh-section-title">24 小时多设备时间泳道</h2>
            {selectedHour !== null ? (
              <button
                type="button"
                className="act-btn quiet"
                onClick={() => setSelectedHour(null)}
              >
                {String(selectedHour).padStart(2, "0")}:00 时段筛选 · 查看全天
              </button>
            ) : null}
          </div>
          <div className="mh-legend">
            <span>
              <i className="mh-leg-dot active" /> 使用
            </span>
            <span>
              <i className="mh-leg-dot idle" /> 空闲
            </span>
            <span>
              <i className="mh-leg-dot point" /> 单次记录
            </span>
          </div>
        </div>

        <div className="mh-card mh-swimlane-card">
          <div className="mh-hour-axis">
            <div className="mh-axis-spacer" />
            <div className="mh-hour-buttons">
              {Array.from({ length: 24 }, (_, h) => (
                <button
                  key={h}
                  type="button"
                  className={`mh-hour-cell ${selectedHour === h ? "selected" : ""}`}
                  title={`点击筛选 ${String(h).padStart(2, "0")}:00 – ${String(h + 1).padStart(2, "0")}:00`}
                  onClick={() => setSelectedHour((prev) => (prev === h ? null : h))}
                >
                  {h % 3 === 0 ? String(h).padStart(2, "0") : ""}
                </button>
              ))}
            </div>
          </div>

          <div className="mh-lanes">
            {(day?.swimlanes ?? []).length === 0 ? (
              <div className="mh-empty-inline">当日暂无设备活动时间轴</div>
            ) : (
              (day?.swimlanes ?? []).map((lane) => (
                <div key={lane.device_id} className="mh-lane-row">
                  <div className="mh-lane-label" title={lane.name}>
                    <span className="mh-lane-name">{lane.name}</span>
                    <span className="mh-lane-plat">{lane.platform}</span>
                  </div>
                  <div className="mh-lane-track">
                    {Array.from({ length: 24 }, (_, h) => (
                      <button
                        key={h}
                        type="button"
                        aria-label={`${lane.name} ${h}点`}
                        className={`mh-track-slot ${selectedHour === h ? "selected" : ""}`}
                        onClick={() => setSelectedHour((prev) => (prev === h ? null : h))}
                      />
                    ))}

                    {lane.segments.map((seg) => {
                      const s = Math.max(dayStartMs, seg.start_utc_ms);
                      const e = Math.min(dayEndMs, seg.end_utc_ms);
                      if (e <= s) return null;
                      const leftPct = ((s - dayStartMs) / 86_400_000) * 100;
                      const widthPct = Math.max(0.45, ((e - s) / 86_400_000) * 100);
                      const segHour = new Date(seg.start_utc_ms).getHours();
                      const tip = `${fmtClock(seg.start_utc_ms)}–${fmtClock(seg.end_utc_ms)} ${seg.app_name}${
                        viewMode === "private" && seg.title ? ` (${seg.title})` : ""
                      }`;
                      return (
                        <button
                          key={seg.id}
                          type="button"
                          title={tip}
                          className={`mh-lane-bar ${seg.is_idle ? "idle" : "active"} ${
                            seg.is_blacklisted ? "private" : ""
                          }`}
                          style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                          onClick={() => setSelectedHour((prev) => (prev === segHour ? null : segHour))}
                        />
                      );
                    })}

                    {lane.point_events.map((pt) => {
                      if (pt.utc_ms < dayStartMs || pt.utc_ms > dayEndMs) return null;
                      const leftPct = ((pt.utc_ms - dayStartMs) / 86_400_000) * 100;
                      const tip = `${fmtClock(pt.utc_ms)} ${pt.label}${
                        viewMode === "private" && pt.detail ? ` · ${pt.detail}` : ""
                      }`;
                      return (
                        <span
                          key={pt.id}
                          className="mh-point-dot"
                          style={{ left: `${leftPct}%` }}
                          title={tip}
                        />
                      );
                    })}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </section>

      {/* 5. Two-Column Full-Day Details */}
      <section className="mh-two-col">
        {/* Left: App Records + Time Breakdown */}
        <div className="mh-col-main">
          <div className="mh-section-head">
            <h2 className="mh-section-title">全天记录 · 应用记录</h2>
            <div className="mh-filter-pills">
              <button
                type="button"
                className={`mh-pill ${selectedDeviceId === null ? "active" : ""}`}
                onClick={() => setSelectedDeviceId(null)}
              >
                全部设备
              </button>
              {(day?.devices ?? []).map((d) => (
                <button
                  key={d.device_id}
                  type="button"
                  className={`mh-pill ${selectedDeviceId === d.device_id ? "active" : ""}`}
                  onClick={() => setSelectedDeviceId(d.device_id)}
                >
                  {d.name}
                </button>
              ))}
            </div>
          </div>

          <div className="mh-card mh-breakdown-card">
            <button
              type="button"
              className="mh-collapse-head"
              onClick={() => setShowAppsBreakdown((v) => !v)}
            >
              <span>时间花在哪里</span>
              <span className="mh-section-hint">{showAppsBreakdown ? "收起" : "展开"}</span>
            </button>
            {showAppsBreakdown ? (
              <div className="mh-app-bars">
                {(day?.app_breakdown ?? []).slice(0, 6).map((item) => (
                  <div key={item.app_name} className="mh-app-bar-row">
                    <div className="mh-app-bar-meta">
                      <span>{item.app_name}</span>
                      <span>
                        {fmtDuration(item.duration_ms)} ({item.pct}%)
                      </span>
                    </div>
                    <div className="mh-app-bar-track">
                      <div
                        className="mh-app-bar-fill"
                        style={{ width: `${Math.max(3, item.pct)}%` }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            ) : null}
          </div>

          <div className="mh-card mh-timeline-list">
            {filteredHourlyGroups.length === 0 ? (
              <div className="mh-empty-inline">
                {selectedHour !== null ? `${selectedHour}:00 时段内暂无活动记录` : "当日暂无活动记录"}
              </div>
            ) : (
              filteredHourlyGroups.map((group) => (
                <div key={group.hour} className="mh-hour-group">
                  <div className="mh-hour-group-head">
                    <span className="mh-hour-badge">
                      <Clock size={12} />
                      <span>{String(group.hour).padStart(2, "0")}:00</span>
                    </span>
                    <span className="mh-section-hint">{fmtDuration(group.total_ms)}</span>
                  </div>
                  <div className="mh-hour-items">
                    {group.items.map((item) => (
                      <div key={item.id} className="mh-act-row">
                        <span className="mh-act-time">
                          {fmtClock(item.start_utc_ms)}–{fmtClock(item.end_utc_ms)}
                        </span>
                        <div className="mh-act-body">
                          <div className="mh-act-top">
                            <span className="mh-act-app">{item.app_name}</span>
                            <span className="mh-act-dev">{item.device_name}</span>
                            {item.plan_name ? <span className="mh-act-plan">{item.plan_name}</span> : null}
                          </div>
                          {viewMode === "private" && item.title ? (
                            <div className="mh-act-title">{item.title}</div>
                          ) : null}
                        </div>
                        <span className="mh-act-dur">{fmtDuration(item.duration_ms)}</span>
                      </div>
                    ))}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>

        {/* Right: Location + Body Summary */}
        <div className="mh-col-side">
          <div className="mh-section-head">
            <h2 className="mh-section-title">位置记录</h2>
            <span className="mh-section-hint">
              {viewMode === "private" ? "Android 预留表" : "已脱敏"}
            </span>
          </div>

          <div className="mh-card mh-side-card">
            {viewMode === "public" ? (
              <div className="mh-redacted-box">
                <Lock size={16} />
                <div>
                  <div className="mh-redacted-title">公开只读视图已隐藏精确位置</div>
                  <div className="mh-redacted-desc">
                    切换到私人视图并验证 Token 后，可查看地点与轨迹点记录。
                  </div>
                </div>
              </div>
            ) : (day?.locations ?? []).length === 0 ? (
              <div className="mh-empty-inline">当日暂无位置轨迹点（待 Phase 2 Android 端接入）</div>
            ) : (
              <div className="mh-loc-list">
                {(day?.locations ?? []).map((loc) => (
                  <div key={loc.id} className="mh-loc-row">
                    <MapPin size={14} />
                    <div style={{ flex: 1 }}>
                      <div className="mh-loc-place">{loc.place_name || loc.redacted_area || "未知地点"}</div>
                      <div className="mh-section-hint">
                        {fmtClock(loc.utc_ms)}
                        {loc.accuracy_m ? ` · 精度 ${Math.round(loc.accuracy_m)}m` : ""}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="mh-section-head" style={{ marginTop: 18 }}>
            <h2 className="mh-section-title">身体记录摘要</h2>
          </div>

          <div className="mh-card mh-side-card mh-body-summary">
            <div className="mh-stat-line">
              <span>今日步数</span>
              <strong>{(health?.steps ?? 0).toLocaleString()} 步</strong>
            </div>
            <div className="mh-stat-line">
              <span>心率范围</span>
              <strong>
                {health?.hr_min != null && health?.hr_max != null
                  ? `${health.hr_min} – ${health.hr_max} bpm`
                  : "—"}
              </strong>
            </div>
            <div className="mh-stat-line">
              <span>静息心率</span>
              <strong>{health?.hr_resting != null ? `${health.hr_resting} bpm` : "—"}</strong>
            </div>
            <div className="mh-stat-line">
              <span>血氧饱和度</span>
              <strong>{health?.spo2_latest != null ? `${health.spo2_latest}%` : "—"}</strong>
            </div>
            <div className="mh-stat-line">
              <span>夜间睡眠</span>
              <strong>
                {health?.sleep
                  ? `${fmtMinutesDuration(health.sleep.duration_min)} (深睡 ${health.sleep.deep_min}m)`
                  : "—"}
              </strong>
            </div>
          </div>
        </div>
      </section>

      {/* Connection / Private View Token Modal */}
      {connectModalOpen ? (
        <div
          className="koma-modal-backdrop"
          role="presentation"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setConnectModalOpen(false);
          }}
        >
          <div className="koma-modal koma-modal-wide" role="dialog" aria-modal="true" aria-labelledby="komaMonitorConnTitle">
            <div className="koma-modal-head">
              <h2 id="komaMonitorConnTitle" className="koma-modal-title">
                云端监控与私人视图鉴权
              </h2>
              <button
                type="button"
                className="icon-act-btn"
                aria-label="关闭弹窗"
                onClick={() => setConnectModalOpen(false)}
              >
                <X size={14} />
              </button>
            </div>
            <form className="koma-modal-form" onSubmit={handleSaveConnectModal}>
              <label className="koma-field">
                <span>Cloudflare Worker 服务地址</span>
                <input
                  type="text"
                  placeholder="http://127.0.0.1:8787 或 https://koma-monitor-api.xxx.workers.dev"
                  value={draftUrl}
                  onChange={(e) => setDraftUrl(e.target.value)}
                />
                <span className="mh-section-hint">留空时自动展示本地演示数据预览</span>
              </label>

              <label className="koma-field">
                <span>私人视图 Token（PRIVATE_VIEW_TOKEN，仅存于当前浏览器）</span>
                <input
                  type="password"
                  placeholder="用于解锁窗口标题与位置记录，公开访问无需填写"
                  value={draftToken}
                  onChange={(e) => setDraftToken(e.target.value)}
                />
              </label>

              <div className="koma-modal-actions">
                <button
                  type="button"
                  className="act-btn"
                  onClick={() => setConnectModalOpen(false)}
                >
                  取消
                </button>
                <button type="submit" className="act-btn primary">
                  保存并应用
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}
    </div>
  );
}

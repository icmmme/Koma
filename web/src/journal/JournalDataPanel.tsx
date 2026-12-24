import { useEffect, useState, type FormEvent } from "react";
import { FolderOpen, RefreshCw, X } from "lucide-react";
import { desktopApi, type UpdateInfo } from "../api/tauri";
import type { JournalStatus, PrivacyPatch } from "../types/journal";
import type { MonitorDayDto } from "../types/monitor";
import type { JournalBundle } from "./model";

interface JournalDataPanelProps {
  snapshot: JournalStatus;
  stats: MonitorDayDto["stats"] | undefined;
  source: JournalBundle["source"] | undefined;
  origin: string;
  usesSyncOrigin: boolean;
  onSaveOrigin: (event: FormEvent<HTMLFormElement>) => void;
  onSavePrivacy: (partial: PrivacyPatch) => Promise<void>;
  onTriggerCloudSyncNow: () => Promise<{ ok: boolean; synced_segments: number; message: string }>;
  onOpenDataFolder: () => void;
  onToast: (msg: string) => void;
}

type ModalKind = "cloud" | "exclusions" | null;

function slashDate(iso: string): string {
  const parts = iso.split("-").map(Number);
  if (parts.length !== 3 || parts.some(Number.isNaN)) return iso.replaceAll("-", "/");
  return `${parts[0]}/${parts[1]}/${parts[2]}`;
}

export function JournalDataPanel({
  snapshot,
  stats,
  source,
  origin,
  usesSyncOrigin,
  onSaveOrigin,
  onSavePrivacy,
  onTriggerCloudSyncNow,
  onOpenDataFolder,
  onToast,
}: JournalDataPanelProps) {
  const settings = snapshot.settings;
  const launchAtStartup = Boolean(settings.launch_at_startup);
  const cloudEnabled = Boolean(settings.cloud_sync_enabled && settings.cloud_sync_url);

  const [activeModal, setActiveModal] = useState<ModalKind>(null);
  const [syncingCloud, setSyncingCloud] = useState(false);

  // Cloud sync modal state
  const [cloudOn, setCloudOn] = useState(Boolean(settings.cloud_sync_enabled));
  const [cloudUrl, setCloudUrl] = useState(settings.cloud_sync_url || "");
  const [cloudDeviceName, setCloudDeviceName] = useState(settings.cloud_device_name || "我的电脑");
  const [cloudIncludeTitles, setCloudIncludeTitles] = useState(settings.cloud_include_titles ?? true);
  const [cloudTokenInput, setCloudTokenInput] = useState("");
  const [cloudSaving, setCloudSaving] = useState(false);

  // Exclusions modal state
  const [procInput, setProcInput] = useState("");
  const [keywordInput, setKeywordInput] = useState("");
  const [procError, setProcError] = useState("");
  const [keywordError, setKeywordError] = useState("");

  // Update state
  const [appVersion, setAppVersion] = useState("");
  const [updateState, setUpdateState] = useState<"idle" | "checking" | "available" | "installing">("idle");
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);

  useEffect(() => {
    void desktopApi.getAppVersion().then(setAppVersion).catch(() => onToast("无法读取客户端版本"));
  }, [onToast]);

  useEffect(() => {
    if (!activeModal) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setActiveModal(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [activeModal]);

  const openCloudModal = () => {
    setCloudOn(Boolean(settings.cloud_sync_enabled));
    setCloudUrl(settings.cloud_sync_url || origin || "https://koma.3652424.xyz:8443");
    setCloudDeviceName(settings.cloud_device_name || "我的电脑");
    setCloudIncludeTitles(settings.cloud_include_titles ?? true);
    setCloudTokenInput("");
    setActiveModal("cloud");
  };

  const handleSaveCloud = async (e: FormEvent) => {
    e.preventDefault();
    setCloudSaving(true);
    try {
      await onSavePrivacy({
        cloud_sync_enabled: cloudOn,
        cloud_sync_url: cloudUrl.trim().replace(/\/+$/, ""),
        cloud_device_name: cloudDeviceName.trim(),
        cloud_include_titles: cloudIncludeTitles,
        cloud_sync_token: cloudTokenInput.trim() || undefined,
      });
      setCloudTokenInput("");
      setActiveModal(null);
      onToast("已保存云端同步配置");
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setCloudSaving(false);
    }
  };

  const handleTriggerCloudSync = async () => {
    if (syncingCloud) return;
    setSyncingCloud(true);
    try {
      const res = await onTriggerCloudSyncNow();
      onToast(res.message || (res.ok ? "云端同步已完成" : "云端同步失败"));
    } catch (err) {
      onToast(err instanceof Error ? err.message : "云端同步失败");
    } finally {
      setSyncingCloud(false);
    }
  };

  const handleAddProcess = async (e: FormEvent) => {
    e.preventDefault();
    const raw = procInput.trim();
    if (!raw) {
      setProcError("请输入进程名，例如 KeePass.exe");
      return;
    }
    const existing = settings.blacklist_processes;
    if (existing.some((p) => p.toLowerCase() === raw.toLowerCase())) {
      setProcError(`「${raw}」已在排除列表中`);
      return;
    }
    setProcError("");
    setProcInput("");
    await onSavePrivacy({ blacklist_processes: [...existing, raw] });
  };

  const handleRemoveProcess = async (item: string) => {
    await onSavePrivacy({
      blacklist_processes: settings.blacklist_processes.filter((p) => p !== item),
    });
  };

  const handleAddKeyword = async (e: FormEvent) => {
    e.preventDefault();
    const raw = keywordInput.trim();
    if (!raw) {
      setKeywordError("请输入关键词，例如 银行 或 密码");
      return;
    }
    const existing = settings.blacklist_keywords;
    if (existing.some((k) => k.toLowerCase() === raw.toLowerCase())) {
      setKeywordError(`「${raw}」已在排除列表中`);
      return;
    }
    setKeywordError("");
    setKeywordInput("");
    await onSavePrivacy({ blacklist_keywords: [...existing, raw] });
  };

  const handleRemoveKeyword = async (item: string) => {
    await onSavePrivacy({
      blacklist_keywords: settings.blacklist_keywords.filter((k) => k !== item),
    });
  };

  const handleCheckUpdate = async () => {
    setUpdateState("checking");
    try {
      const info = await desktopApi.checkForUpdate();
      if (info.available && info.version) {
        setUpdateInfo(info);
        setUpdateState("available");
        onToast(`发现新版本 v${info.version}`);
      } else {
        setUpdateState("idle");
        onToast(`当前已是最新版本 (v${info.current_version || appVersion})`);
      }
    } catch {
      setUpdateState("idle");
      onToast("检查更新失败，请稍后重试");
    }
  };

  const handleInstallUpdate = async () => {
    setUpdateState("installing");
    try {
      await desktopApi.installUpdate();
    } catch {
      setUpdateState("available");
      onToast("下载或安装更新失败");
    }
  };

  const rangeText =
    stats && stats.span_days > 0
      ? `现存记录 ${slashDate(stats.first_date)} 至 ${slashDate(stats.last_date)}`
      : "暂无可显示的记录范围";
  const retentionText = source === "local"
    ? (settings.retention_days > 0 ? `本机明细保留 ${settings.retention_days} 天` : "本机明细长期保留")
    : null;

  return (
    <div className="journal-data-wrap">
      <div className="journal-data">
        <section>
          <h2>记录范围</h2>
          {retentionText && <strong className="journal-data-value">{retentionText}</strong>}
          <p>{rangeText}</p>
        </section>

        <section>
          <h2>读取多端记录</h2>
          {usesSyncOrigin ? (
            <>
              <p>沿用下方本机同步的服务地址</p>
              <code className="journal-service-address">{origin}</code>
            </>
          ) : (
            <form key={origin} onSubmit={onSaveOrigin}>
              <label>
                读取地址
                <input type="url" name="origin" defaultValue={origin} placeholder="https://…" />
              </label>
              <label>
                只读密钥
                <input type="password" name="readKey" autoComplete="off" placeholder="仅本次使用，留空切回公开" />
              </label>
              <button type="submit">保存</button>
            </form>
          )}
        </section>
      </div>

          <div className="journal-settings-section">
            <div className="journal-settings-heading">
              <h2>本机设置</h2>
              <span>Windows 桌面端</span>
            </div>
            <div className="journal-settings-card">
              {snapshot.collector && (
                <div className="journal-setting-row">
                  <div className="journal-setting-info">
                    <div className="journal-setting-title">本机采集 · {{ starting: "启动中", running: "记录中", degraded: "信号中断", stopped: "已停止" }[snapshot.collector.status]}</div>
                    <p>最近采样 {snapshot.collector.last_signal_ms ? new Date(snapshot.collector.last_signal_ms).toLocaleString() : "暂无"} · 最近写入 {snapshot.collector.last_write_ms ? new Date(snapshot.collector.last_write_ms).toLocaleString() : "暂无"}</p>
                  </div>
                </div>
              )}
              <div className="journal-setting-row">
                <div className="journal-setting-info">
                  <div className="journal-setting-title">
                    <span>上传本机活动</span>
                    <span className={`journal-pill ${cloudEnabled ? "is-ok" : ""}`}>
                      {cloudEnabled ? "已开启" : "未启用"}
                    </span>
                  </div>
                  <p>
                    {cloudEnabled
                      ? `设备「${settings.cloud_device_name || "我的电脑"}」· 每 60 秒心跳 / 180 秒同步活动`
                      : "开启后将本机在线状态、电量与脱敏活动同步至 Koma Collector"}
                  </p>
                </div>
                <div className="journal-setting-ctrl">
                  {cloudEnabled && (
                    <button
                      type="button"
                      className="journal-btn-ghost"
                      disabled={syncingCloud}
                      onClick={() => void handleTriggerCloudSync()}
                    >
                      <RefreshCw size={12} />
                      <span>{syncingCloud ? "同步中…" : "立即同步"}</span>
                    </button>
                  )}
                  <button type="button" className="journal-btn" onClick={openCloudModal}>
                    配置同步
                  </button>
                </div>
              </div>

              <div className="journal-setting-row">
                <div className="journal-setting-info">
                  <div className="journal-setting-title">隐私排除</div>
                  <p>
                    已排除 {settings.blacklist_processes.length} 个应用、
                    {settings.blacklist_keywords.length} 个关键词，命中后对外显示为「私密活动」
                  </p>
                </div>
                <div className="journal-setting-ctrl">
                  <button
                    type="button"
                    className="journal-btn"
                    onClick={() => {
                      setProcError("");
                      setKeywordError("");
                      setActiveModal("exclusions");
                    }}
                  >
                    管理
                  </button>
                </div>
              </div>

              <div className="journal-setting-row">
                <div className="journal-setting-info">
                  <div className="journal-setting-title">开机自动启动</div>
                  <p>登录 Windows 时仅启动后台采集。关闭面板后继续记录，可从托盘退出 Koma。</p>
                </div>
                <div className="journal-setting-ctrl">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={launchAtStartup}
                    aria-label="开机自动启动"
                    className={`k-switch ${launchAtStartup ? "on" : ""}`}
                    onClick={() => void onSavePrivacy({ launch_at_startup: !launchAtStartup })}
                  />
                </div>
              </div>
            </div>
          </div>

          <div className="journal-data-foot">
            <button type="button" className="journal-foot-link" onClick={onOpenDataFolder}>
              <FolderOpen size={13} />
              <span>打开本地数据目录</span>
            </button>
            <span className="journal-foot-sep">·</span>
            {updateState === "available" && updateInfo?.version ? (
              <button
                type="button"
                className="journal-foot-link is-accent"
                onClick={() => void handleInstallUpdate()}
              >
                安装更新 v{updateInfo.version}
              </button>
            ) : (
              <button
                type="button"
                className="journal-foot-link"
                disabled={updateState === "checking" || updateState === "installing"}
                onClick={() => void handleCheckUpdate()}
              >
                {updateState === "checking"
                  ? "正在检查更新…"
                  : updateState === "installing"
                    ? "正在安装更新…"
                    : appVersion ? `v${appVersion} 检查更新` : "检查更新"}
              </button>
            )}
          </div>

      {/* 云端同步配置弹窗 */}
      {activeModal === "cloud" && (
        <div
          className="koma-modal-backdrop"
          role="presentation"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setActiveModal(null);
          }}
        >
          <div className="koma-modal koma-modal-wide" role="dialog" aria-modal="true" aria-labelledby="journal-cloud-modal-title">
            <div className="koma-modal-head">
              <h2 id="journal-cloud-modal-title" className="koma-modal-title">云端同步配置</h2>
              <button type="button" className="icon-act-btn" aria-label="关闭弹窗" onClick={() => setActiveModal(null)}>
                <X size={14} />
              </button>
            </div>
            <p className="koma-modal-desc" style={{ marginBottom: 14 }}>
              后台每 60 秒发送设备心跳与电量，每 180 秒同步脱敏后的活动时段到自建 Koma Collector。
            </p>
            <form className="koma-modal-form" onSubmit={(e) => void handleSaveCloud(e)}>
              <div className="s-row" style={{ padding: "8px 0", borderBottom: "1px solid var(--border)" }}>
                <div className="s-info">
                  <div className="s-title">启用云端同步</div>
                  <div className="s-desc">同步设备在线状态、电量与活动时间线</div>
                </div>
                <div className="s-ctrl">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={cloudOn}
                    aria-label="启用云端同步"
                    className={`k-switch ${cloudOn ? "on" : ""}`}
                    onClick={() => setCloudOn((v) => !v)}
                  />
                </div>
              </div>

              <label className="koma-field">
                <span>服务地址 (Collector URL)</span>
                <input
                  type="url"
                  placeholder="https://koma.3652424.xyz:8443"
                  value={cloudUrl}
                  onChange={(e) => setCloudUrl(e.target.value)}
                />
              </label>

              <label className="koma-field">
                <span>设备显示名称</span>
                <input
                  type="text"
                  placeholder="我的电脑"
                  value={cloudDeviceName}
                  onChange={(e) => setCloudDeviceName(e.target.value)}
                />
              </label>

              <label className="koma-field">
                <span>
                  上报密钥 (INGEST_TOKEN)
                  {settings.has_cloud_sync_token ? " · 已保存" : ""}
                </span>
                <input
                  type="password"
                  placeholder={settings.has_cloud_sync_token ? "同一服务可留空，切换服务需重新填写" : "粘贴 INGEST_TOKEN"}
                  value={cloudTokenInput}
                  onChange={(e) => setCloudTokenInput(e.target.value)}
                />
                <small>首次启用从当天开始。更换服务后仅上传切换后的活动。</small>
              </label>

              <div className="s-row" style={{ padding: "8px 0", borderBottom: 0 }}>
                <div className="s-info">
                  <div className="s-title">包含窗口标题</div>
                  <div className="s-desc">公开视图始终脱敏隐藏标题，仅私有视图可见</div>
                </div>
                <div className="s-ctrl">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={cloudIncludeTitles}
                    aria-label="包含窗口标题"
                    className={`k-switch ${cloudIncludeTitles ? "on" : ""}`}
                    onClick={() => setCloudIncludeTitles((v) => !v)}
                  />
                </div>
              </div>

              <div className="koma-modal-actions">
                <button type="button" className="act-btn" onClick={() => setActiveModal(null)}>
                  取消 <span className="kbd-hint">Esc</span>
                </button>
                <button type="submit" className="act-btn primary" disabled={cloudSaving}>
                  {cloudSaving ? "保存中…" : "保存配置"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 隐私排除弹窗 */}
      {activeModal === "exclusions" && (
        <div
          className="koma-modal-backdrop"
          role="presentation"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setActiveModal(null);
          }}
        >
          <div className="koma-modal koma-modal-wide" role="dialog" aria-modal="true" aria-labelledby="journal-exclusions-modal-title">
            <div className="koma-modal-head">
              <h2 id="journal-exclusions-modal-title" className="koma-modal-title">管理隐私排除</h2>
              <button type="button" className="icon-act-btn" aria-label="关闭弹窗" onClick={() => setActiveModal(null)}>
                <X size={14} />
              </button>
            </div>
            <p className="koma-modal-desc" style={{ marginBottom: 14 }}>
              命中以下应用或标题关键词时只记录持续时长，对外显示为「私密活动」且不上传窗口标题。
            </p>
            <div className="koma-modal-form">
              <div className="koma-field">
                <span>隐藏内容的应用</span>
                <div className="chip-row" style={{ marginTop: 2 }}>
                  {settings.blacklist_processes.length > 0 ? (
                    settings.blacklist_processes.map((proc) => (
                      <span className="subtle-chip" key={proc}>
                        <span>{proc}</span>
                        <button
                          type="button"
                          aria-label={`移除应用 ${proc}`}
                          onClick={() => void handleRemoveProcess(proc)}
                        >
                          ×
                        </button>
                      </span>
                    ))
                  ) : (
                    <span className="index-meta">暂无排除应用</span>
                  )}
                </div>
                <form className="bl-add-row" style={{ marginTop: 8 }} onSubmit={(e) => void handleAddProcess(e)}>
                  <input
                    type="text"
                    className="bl-input"
                    style={{ flex: 1 }}
                    placeholder="添加应用进程名，如 Telegram.exe"
                    value={procInput}
                    onChange={(e) => {
                      setProcInput(e.target.value);
                      if (procError) setProcError("");
                    }}
                  />
                  <button type="submit" className="act-btn">
                    添加
                  </button>
                </form>
                {procError && <div className="inline-warn">{procError}</div>}
              </div>

              <div className="koma-field" style={{ marginTop: 4 }}>
                <span>敏感标题关键词</span>
                <div className="chip-row" style={{ marginTop: 2 }}>
                  {settings.blacklist_keywords.length > 0 ? (
                    settings.blacklist_keywords.map((kw) => (
                      <span className="subtle-chip" key={kw}>
                        <span>{kw}</span>
                        <button
                          type="button"
                          aria-label={`移除关键词 ${kw}`}
                          onClick={() => void handleRemoveKeyword(kw)}
                        >
                          ×
                        </button>
                      </span>
                    ))
                  ) : (
                    <span className="index-meta">暂无敏感关键词</span>
                  )}
                </div>
                <form className="bl-add-row" style={{ marginTop: 8 }} onSubmit={(e) => void handleAddKeyword(e)}>
                  <input
                    type="text"
                    className="bl-input"
                    style={{ flex: 1 }}
                    placeholder="添加标题敏感词，如 隐私窗口"
                    value={keywordInput}
                    onChange={(e) => {
                      setKeywordInput(e.target.value);
                      if (keywordError) setKeywordError("");
                    }}
                  />
                  <button type="submit" className="act-btn">
                    添加
                  </button>
                </form>
                {keywordError && <div className="inline-warn">{keywordError}</div>}
              </div>

              <div className="koma-modal-actions">
                <button type="button" className="act-btn primary" onClick={() => setActiveModal(null)}>
                  完成
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

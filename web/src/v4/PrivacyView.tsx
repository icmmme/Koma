import { useEffect, useState, type FormEvent } from "react";
import { ChevronDown, Download, FolderOpen, Sparkles, X } from "lucide-react";
import { desktopApi, type UpdateInfo } from "../api/tauri";
import type { AppSnapshot, OutboundPrivacyLevel, PrivacySettingsDto } from "../types/ledger";
import type { ActionMenuItem } from "./KomaOverlays";
import { formatCnDate } from "./format";

interface PrivacyViewProps {
  snapshot: AppSnapshot;
  onSavePrivacy: (partial: Partial<PrivacySettingsDto>) => Promise<void>;
  onSaveApiKey: (kind: "text" | "vision" | "cloud_sync", apiKey: string) => Promise<void>;
  onTriggerCloudSyncNow: () => Promise<{ ok: boolean; synced_segments: number; message: string }>;
  onOpenMenuAt: (x: number, y: number, items: ActionMenuItem[]) => void;
  onRequestConfirm: (opts: {
    title: string;
    description: string;
    confirmLabel: string;
    onConfirm: () => void;
  }) => void;
  onOpenDataFolder: () => void;
  onOpenExportMenu: (x: number, y: number) => void;
  onPurgeHistoryDetailsNow: () => Promise<void>;
  onToast: (msg: string, undo?: (() => void) | null) => void;
  onOpenMenu: () => void;
  navOpen: boolean;
}

type ProviderPresetId = "ollama" | "deepseek" | "openai" | "custom";
type ModalKind = "model" | "exclusions" | "logs" | "cloud" | null;

const IDLE_OPTIONS: Array<{ minutes: number; label: string }> = [
  { minutes: 3, label: "3 分钟" },
  { minutes: 5, label: "5 分钟（推荐）" },
  { minutes: 10, label: "10 分钟" },
  { minutes: 15, label: "15 分钟" },
];

const RETENTION_OPTIONS: Array<{ days: number; label: string }> = [
  { days: 7, label: "7 天后" },
  { days: 30, label: "30 天后（推荐）" },
  { days: 90, label: "90 天后" },
  { days: 0, label: "停用（永久保留）" },
];

function detectPreset(baseUrl: string): ProviderPresetId {
  const lower = baseUrl.trim().toLowerCase();
  if (lower.includes("localhost:11434") || lower.includes("127.0.0.1:11434")) return "ollama";
  if (lower.includes("api.deepseek.com")) return "deepseek";
  if (lower.includes("api.openai.com")) return "openai";
  return lower ? "custom" : "ollama";
}

function modelConnectionSummary(settings: PrivacySettingsDto): {
  statusLabel: string;
  connected: boolean;
  detail: string;
} {
  const baseUrl = settings.text_model_base_url.trim();
  const model = settings.text_model_name.trim();
  if (!baseUrl || !model) {
    return {
      statusLabel: "未配置",
      connected: false,
      detail: "支持本地离线模型（Ollama）或云端接口",
    };
  }
  const preset = detectPreset(baseUrl);
  if (preset === "ollama") {
    return {
      statusLabel: "已连接 · 本地模型",
      connected: true,
      detail: `当前模型 ${model}（离线运行）`,
    };
  }
  const providerName = preset === "deepseek" ? "DeepSeek" : preset === "openai" ? "OpenAI" : "自定义接口";
  if (!settings.has_text_api_key) {
    return {
      statusLabel: `待填密钥 · ${providerName}`,
      connected: false,
      detail: `当前模型 ${model}，请先填写 API Key`,
    };
  }
  return {
    statusLabel: `已连接 · ${providerName}`,
    connected: true,
    detail: `当前模型 ${model}`,
  };
}

export function PrivacyView({
  snapshot,
  onSavePrivacy,
  onSaveApiKey,
  onTriggerCloudSyncNow,
  onOpenMenuAt,
  onRequestConfirm,
  onOpenDataFolder,
  onOpenExportMenu,
  onPurgeHistoryDetailsNow,
  onToast,
  onOpenMenu,
  navOpen,
}: PrivacyViewProps) {
  const { settings } = snapshot;
  const [activeModal, setActiveModal] = useState<ModalKind>(null);
  const [appVersion, setAppVersion] = useState("0.2.1");
  const [updateState, setUpdateState] = useState<UpdateInfo | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [purging, setPurging] = useState(false);

  // Model modal state
  const [preset, setPreset] = useState<ProviderPresetId>(() =>
    detectPreset(settings.text_model_base_url)
  );
  const [textBaseUrl, setTextBaseUrl] = useState(settings.text_model_base_url);
  const [textModelName, setTextModelName] = useState(settings.text_model_name);
  const [textApiKey, setTextApiKey] = useState("");
  const [clearSavedKey, setClearSavedKey] = useState(false);
  const [savingModel, setSavingModel] = useState(false);

  // Exclusions modal state
  const [newProc, setNewProc] = useState("");
  const [procError, setProcError] = useState("");
  const [newKeyword, setNewKeyword] = useState("");
  const [keywordError, setKeywordError] = useState("");

  // Cloud sync modal state
  const [cloudUrlInput, setCloudUrlInput] = useState(settings.cloud_sync_url ?? "");
  const [cloudDeviceNameInput, setCloudDeviceNameInput] = useState(
    settings.cloud_device_name ?? ""
  );
  const [cloudEnabledInput, setCloudEnabledInput] = useState(Boolean(settings.cloud_sync_enabled));
  const [cloudIncludeTitlesInput, setCloudIncludeTitlesInput] = useState(
    settings.cloud_include_titles ?? true
  );
  const [cloudTokenInput, setCloudTokenInput] = useState("");
  const [clearCloudToken, setClearCloudToken] = useState(false);
  const [savingCloud, setSavingCloud] = useState(false);
  const [syncingCloud, setSyncingCloud] = useState(false);

  useEffect(() => {
    void desktopApi.getAppVersion().then(setAppVersion).catch(() => {});
  }, []);

  useEffect(() => {
    if (!activeModal) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setActiveModal(null);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [activeModal]);

  const openModelModal = () => {
    const detected = detectPreset(settings.text_model_base_url);
    setPreset(detected);
    setTextBaseUrl(
      settings.text_model_base_url ||
        (detected === "ollama" ? "http://localhost:11434/v1" : "")
    );
    setTextModelName(
      settings.text_model_name || (detected === "ollama" ? "qwen2.5:7b" : "")
    );
    setTextApiKey("");
    setClearSavedKey(false);
    setActiveModal("model");
  };

  const handleSelectPreset = (nextPreset: ProviderPresetId) => {
    setPreset(nextPreset);
    if (nextPreset === "ollama") {
      setTextBaseUrl("http://localhost:11434/v1");
      if (!textModelName || textModelName === "deepseek-chat" || textModelName === "gpt-4o-mini") {
        setTextModelName("qwen2.5:7b");
      }
    } else if (nextPreset === "deepseek") {
      setTextBaseUrl("https://api.deepseek.com/v1");
      if (!textModelName || textModelName === "qwen2.5:7b" || textModelName === "gpt-4o-mini") {
        setTextModelName("deepseek-chat");
      }
    } else if (nextPreset === "openai") {
      setTextBaseUrl("https://api.openai.com/v1");
      if (!textModelName || textModelName === "qwen2.5:7b" || textModelName === "deepseek-chat") {
        setTextModelName("gpt-4o-mini");
      }
    }
  };

  const handleSaveModelModal = async (e: FormEvent) => {
    e.preventDefault();
    if (savingModel) return;
    setSavingModel(true);
    try {
      await onSavePrivacy({
        text_model_base_url: textBaseUrl.trim(),
        text_model_name: textModelName.trim(),
      });
      if (clearSavedKey) {
        await onSaveApiKey("text", "");
      } else if (textApiKey.trim()) {
        await onSaveApiKey("text", textApiKey.trim());
      }
      setActiveModal(null);
      onToast("已保存 AI 模型配置", null);
    } finally {
      setSavingModel(false);
    }
  };

  const handleAddProc = (e: FormEvent) => {
    e.preventDefault();
    const val = newProc.trim();
    if (!val) return;
    const procs = settings.blacklist_processes;
    if (procs.some((p) => p.toLowerCase() === val.toLowerCase())) {
      setProcError(`「${val}」已在列表中`);
      return;
    }
    setProcError("");
    setNewProc("");
    void onSavePrivacy({ blacklist_processes: [...procs, val] });
  };

  const handleRemoveProc = (target: string) => {
    void onSavePrivacy({
      blacklist_processes: settings.blacklist_processes.filter((p) => p !== target),
    });
  };

  const handleAddKeyword = (e: FormEvent) => {
    e.preventDefault();
    const val = newKeyword.trim();
    if (!val) return;
    const kws = settings.blacklist_keywords;
    if (kws.some((k) => k.toLowerCase() === val.toLowerCase())) {
      setKeywordError(`「${val}」已在列表中`);
      return;
    }
    setKeywordError("");
    setNewKeyword("");
    void onSavePrivacy({ blacklist_keywords: [...kws, val] });
  };

  const handleRemoveKeyword = (target: string) => {
    void onSavePrivacy({
      blacklist_keywords: settings.blacklist_keywords.filter((k) => k !== target),
    });
  };

  const openCloudModal = () => {
    setCloudUrlInput(settings.cloud_sync_url ?? "");
    setCloudDeviceNameInput(settings.cloud_device_name ?? "");
    setCloudEnabledInput(Boolean(settings.cloud_sync_enabled));
    setCloudIncludeTitlesInput(settings.cloud_include_titles ?? true);
    setCloudTokenInput("");
    setClearCloudToken(false);
    setActiveModal("cloud");
  };

  const handleSaveCloudModal = async (e: FormEvent) => {
    e.preventDefault();
    if (savingCloud) return;
    setSavingCloud(true);
    try {
      await onSavePrivacy({
        cloud_sync_enabled: cloudEnabledInput,
        cloud_sync_url: cloudUrlInput.trim().replace(/\/+$/, ""),
        cloud_device_name: cloudDeviceNameInput.trim(),
        cloud_include_titles: cloudIncludeTitlesInput,
      });
      if (clearCloudToken) {
        await onSaveApiKey("cloud_sync", "");
      } else if (cloudTokenInput.trim()) {
        await onSaveApiKey("cloud_sync", cloudTokenInput.trim());
      }
      setActiveModal(null);
      onToast(
        cloudEnabledInput ? "已保存云端同步配置（Token 已本机加密）" : "已保存云端同步配置",
        null
      );
    } finally {
      setSavingCloud(false);
    }
  };

  const handleTriggerCloudSync = async () => {
    if (syncingCloud) return;
    setSyncingCloud(true);
    try {
      const res = await onTriggerCloudSyncNow();
      onToast(res.message, null);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "同步失败，请检查云端配置", null);
    } finally {
      setSyncingCloud(false);
    }
  };

  const handleCheckUpdate = () => {
    setCheckingUpdate(true);
    void desktopApi
      .checkForUpdate()
      .then((info) => setUpdateState(info))
      .finally(() => setCheckingUpdate(false));
  };

  const isAiEnabled = settings.outbound_level !== "local_only";
  const aiDescEnabled = Boolean(settings.ai_descriptions_enabled);
  const idleMinutes = settings.idle_timeout_minutes ?? 5;
  const launchAtStartup = Boolean(settings.launch_at_startup);
  const dateInfo = formatCnDate(snapshot.summary.date);
  const connSummary = modelConnectionSummary(settings);
  const activeIdle =
    IDLE_OPTIONS.find((o) => o.minutes === idleMinutes) ?? {
      minutes: idleMinutes,
      label: `${idleMinutes} 分钟`,
    };
  const activeRetention =
    RETENTION_OPTIONS.find((o) => o.days === settings.retention_days) ?? {
      days: settings.retention_days,
      label: settings.retention_days === 0 ? "停用（永久保留）" : `${settings.retention_days} 天后`,
    };
  const showLogsButton = isAiEnabled || snapshot.outbound_logs.length > 0;

  return (
    <>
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
          <h1 className="page-title">偏好设置</h1>
        </div>
        <div className="total-block">
          <div className="total-sub">所有时间账目只存在你的电脑里</div>
        </div>
      </div>

      {/* 1. 通用 */}
      <div className="s-section">
        <div className="s-section-title">通用</div>
        <div className="s-card">
          <div className="s-row">
            <div className="s-info">
              <div className="s-title">开机自动启动</div>
              <div className="s-desc">登录 Windows 时自动在后台开始记录</div>
            </div>
            <div className="s-ctrl">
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

      {/* 2. 记录与归类 */}
      <div className="s-section">
        <div className="s-section-title">记录与归类</div>
        <div className="s-card">
          <div className="s-row">
            <div className="s-info">
              <div className="s-title">空闲离开判定</div>
              <div className="s-desc">超过设定时间无键鼠操作自动暂停计时</div>
            </div>
            <div className="s-ctrl">
              <button
                type="button"
                className="k-select-btn"
                aria-label="空闲离开判定"
                onClick={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  onOpenMenuAt(
                    rect.left,
                    rect.bottom + 6,
                    IDLE_OPTIONS.map((opt) => ({
                      type: "item",
                      id: `idle-${opt.minutes}`,
                      label: opt.label,
                      active: idleMinutes === opt.minutes,
                      onSelect: () => void onSavePrivacy({ idle_timeout_minutes: opt.minutes }),
                    }))
                  );
                }}
              >
                <span>{activeIdle.label}</span>
                <ChevronDown size={14} />
              </button>
            </div>
          </div>

          <div className="s-row">
            <div className="s-info">
              <div className="s-title">归类方式</div>
              <div className="s-desc">优先按关键词与网址规则切分，未知片段可交由 AI 补充</div>
            </div>
            <div className="s-ctrl">
              <button
                type="button"
                className="k-select-btn"
                aria-label="归类方式"
                onClick={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  const modes: Array<{ id: OutboundPrivacyLevel; label: string }> = [
                    { id: "text_only", label: "AI + 规则（推荐）" },
                    { id: "local_only", label: "仅按规则" },
                  ];
                  onOpenMenuAt(
                    rect.left,
                    rect.bottom + 6,
                    modes.map((m) => ({
                      type: "item",
                      id: `mode-${m.id}`,
                      label: m.label,
                      active:
                        m.id === "local_only" ? !isAiEnabled : isAiEnabled,
                      onSelect: () => void onSavePrivacy({ outbound_level: m.id }),
                    }))
                  );
                }}
              >
                <span>{isAiEnabled ? "AI + 规则（推荐）" : "仅按规则"}</span>
                <ChevronDown size={14} />
              </button>
            </div>
          </div>

          {isAiEnabled ? (
            <>
              <div className="s-row">
                <div className="s-info">
                  <div className="s-title">AI 生成条目描述</div>
                  <div className="s-desc">为较长的时间段补一句简短概括，方便事后回顾</div>
                </div>
                <div className="s-ctrl">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={aiDescEnabled}
                    aria-label="AI 生成条目描述"
                    className={`k-switch ${aiDescEnabled ? "on" : ""}`}
                    onClick={() =>
                      void onSavePrivacy({ ai_descriptions_enabled: !aiDescEnabled })
                    }
                  />
                </div>
              </div>

              <div className="s-row">
                <div className="s-info">
                  <div className="s-title">
                    <span>AI 模型</span>
                    <span className={`status-pill ${connSummary.connected ? "ok" : "idle"}`}>
                      {connSummary.statusLabel}
                    </span>
                  </div>
                  <div className="s-desc">{connSummary.detail}</div>
                </div>
                <div className="s-ctrl">
                  <button type="button" className="act-btn" onClick={openModelModal}>
                    配置…
                  </button>
                </div>
              </div>
            </>
          ) : null}
        </div>
      </div>

      {/* 3. 隐私与数据 */}
      <div className="s-section">
        <div className="s-section-title">隐私与数据</div>
        <div className="s-card">
          <div className="s-row">
            <div className="s-info">
              <div className="s-title">隐私排除</div>
              <div className="s-desc">命中选定应用或敏感词时只记时长，不保存窗口标题</div>
            </div>
            <div className="s-ctrl">
              <button
                type="button"
                className="act-btn"
                onClick={() => {
                  setProcError("");
                  setKeywordError("");
                  setActiveModal("exclusions");
                }}
              >
                管理…
              </button>
            </div>
          </div>

          <div className="s-row">
            <div className="s-info">
              <div className="s-title">定期清理明细</div>
              <div className="s-desc">
                按周期自动清除详细窗口标题，每日总时长与目标统计保持不变
              </div>
            </div>
            <div className="s-ctrl">
              <button
                type="button"
                className="k-select-btn"
                aria-label="定期清理明细"
                onClick={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  onOpenMenuAt(
                    rect.left,
                    rect.bottom + 6,
                    RETENTION_OPTIONS.map((opt) => ({
                      type: "item",
                      id: `ret-${opt.days}`,
                      label: opt.label,
                      active: settings.retention_days === opt.days,
                      onSelect: () => {
                        void onSavePrivacy({ retention_days: opt.days }).then(() => {
                          onToast(
                            opt.days === 0
                              ? "已停用定期清理明细"
                              : `已设为 ${opt.days} 天后自动清理历史明细`,
                            null
                          );
                        });
                      },
                    }))
                  );
                }}
              >
                <span>{activeRetention.label}</span>
                <ChevronDown size={14} />
              </button>
            </div>
          </div>

          <div className="s-row">
            <div className="s-info">
              <div className="s-title">清理历史明细</div>
              <div className="s-desc">
                立即抹除过去已记录的窗口标题明细，每日汇总与目标时长保持不变，操作不可撤销
              </div>
            </div>
            <div className="s-ctrl">
              <button
                type="button"
                className="act-btn danger-quiet"
                disabled={purging}
                onClick={() => {
                  onRequestConfirm({
                    title: "清除过去的历史明细？",
                    description:
                      "将抹除今天之前所有时段的窗口标题与原始事件记录。你的每日总时长、热力图和各目标累计时长均完整保留，操作不可撤销。",
                    confirmLabel: "清除明细",
                    onConfirm: () => {
                      setPurging(true);
                      void onPurgeHistoryDetailsNow()
                        .then(() => onToast("已清除历史明细，每日汇总已保留", null))
                        .finally(() => setPurging(false));
                    },
                  });
                }}
              >
                {purging ? "清理中..." : "清除明细"}
              </button>
            </div>
          </div>

          <div className="s-row">
            <div className="s-info">
              <div className="s-title">本机数据</div>
              <div className="s-desc">查看或备份电脑上的本地活动记录</div>
            </div>
            <div className="s-ctrl">
              <button
                type="button"
                className="act-btn"
                title="导出 Markdown 日报或 CSV 明细"
                onClick={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  onOpenExportMenu(rect.left, rect.bottom + 6);
                }}
              >
                <Download size={13} />
                <span>导出本地记录</span>
              </button>
              <button type="button" className="act-btn" onClick={onOpenDataFolder}>
                <FolderOpen size={13} />
                <span>打开文件夹</span>
              </button>
            </div>
          </div>

          <div className="s-row">
            <div className="s-info">
              <div className="s-title">
                <span>云端监控同步</span>
                <span
                  className={`status-pill ${
                    settings.cloud_sync_enabled && settings.cloud_sync_url ? "ok" : "idle"
                  }`}
                >
                  {settings.cloud_sync_enabled && settings.cloud_sync_url ? "已开启" : "未启用"}
                </span>
              </div>
              <div className="s-desc">
                {settings.cloud_sync_enabled && settings.cloud_sync_url
                  ? `设备「${settings.cloud_device_name || "Windows 电脑"}」异步同步至自建 Worker`
                  : "可选将电量状态与脱敏时段同步至私有 Cloudflare Worker，本地 SQLite 仍为主数据源"}
              </div>
            </div>
            <div className="s-ctrl">
              {settings.cloud_sync_enabled && settings.cloud_sync_url ? (
                <button
                  type="button"
                  className="act-btn quiet"
                  disabled={syncingCloud}
                  onClick={() => void handleTriggerCloudSync()}
                >
                  {syncingCloud ? "同步中..." : "立即同步"}
                </button>
              ) : null}
              <button type="button" className="act-btn" onClick={openCloudModal}>
                配置…
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* 4. 关于 */}
      <div className="s-section">
        <div className="s-section-title">关于</div>
        <div className="s-card">
          <div className="s-row">
            <div className="s-info">
              <div className="s-title">Koma v{appVersion}</div>
              <div className="s-desc">
                {snapshot.outbound_logs.length > 0
                  ? `${dateInfo.short} AI 辅助判断 ${snapshot.outbound_logs.length} 次`
                  : `${dateInfo.short}全部记录由本地规则完成`}
              </div>
            </div>
            <div className="s-ctrl">
              {showLogsButton ? (
                <button
                  type="button"
                  className="act-btn quiet"
                  onClick={() => setActiveModal("logs")}
                >
                  AI 使用记录
                </button>
              ) : null}
              <button
                type="button"
                className="act-btn"
                disabled={checkingUpdate}
                onClick={handleCheckUpdate}
              >
                {checkingUpdate ? "检查中..." : "检查更新"}
              </button>
              {updateState?.available ? (
                <button
                  type="button"
                  className="act-btn primary"
                  onClick={() => void desktopApi.installUpdate()}
                >
                  安装 v{updateState.version}
                </button>
              ) : updateState ? (
                <span className="index-meta">已是最新</span>
              ) : null}
            </div>
          </div>
        </div>
      </div>

      {/* Modal 1: 配置 AI 模型 */}
      {activeModal === "model" ? (
        <div
          className="koma-modal-backdrop"
          role="presentation"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setActiveModal(null);
          }}
        >
          <div className="koma-modal koma-modal-wide" role="dialog" aria-modal="true" aria-labelledby="komaAiModalTitle">
            <div className="koma-modal-head">
              <h2 id="komaAiModalTitle" className="koma-modal-title">
                配置 AI 模型
              </h2>
              <button
                type="button"
                className="icon-act-btn"
                aria-label="关闭弹窗"
                onClick={() => setActiveModal(null)}
              >
                <X size={14} />
              </button>
            </div>
            <form className="koma-modal-form" onSubmit={(e) => void handleSaveModelModal(e)}>
              <div className="koma-field">
                <span>服务预设</span>
                <div className="k-seg" style={{ alignSelf: "flex-start" }}>
                  {(
                    [
                      { id: "ollama", label: "本地 Ollama" },
                      { id: "deepseek", label: "DeepSeek" },
                      { id: "openai", label: "OpenAI" },
                      { id: "custom", label: "自定义" },
                    ] as const
                  ).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      className={preset === item.id ? "active" : ""}
                      onClick={() => handleSelectPreset(item.id)}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="koma-field-grid">
                <label className="koma-field">
                  <span>模型名称</span>
                  <input
                    type="text"
                    placeholder="如 qwen2.5:7b 或 deepseek-chat"
                    value={textModelName}
                    onChange={(e) => setTextModelName(e.target.value)}
                  />
                </label>

                <label className="koma-field">
                  <span>
                    {preset === "ollama"
                      ? "API Key（本地模型可留空）"
                      : settings.has_text_api_key && !clearSavedKey
                        ? `API Key（已存 ${settings.text_api_key_hint || "****"}）`
                        : "API Key"}
                  </span>
                  <div style={{ display: "flex", gap: 6 }}>
                    <input
                      type="password"
                      placeholder={
                        preset === "ollama"
                          ? "无需填写"
                          : settings.has_text_api_key && !clearSavedKey
                            ? "留空则保持原密钥不变"
                            : "输入密钥（本机加密存储）"
                      }
                      value={textApiKey}
                      onChange={(e) => {
                        setTextApiKey(e.target.value);
                        if (e.target.value.trim()) setClearSavedKey(false);
                      }}
                    />
                    {settings.has_text_api_key && !clearSavedKey ? (
                      <button
                        type="button"
                        className="act-btn quiet"
                        style={{ flexShrink: 0 }}
                        onClick={() => {
                          setTextApiKey("");
                          setClearSavedKey(true);
                        }}
                      >
                        清除
                      </button>
                    ) : null}
                  </div>
                </label>
              </div>

              <details className="frag-details" open={preset === "custom"}>
                <summary>自定义接口地址（Base URL）</summary>
                <div className="koma-field" style={{ marginTop: 8 }}>
                  <input
                    type="text"
                    placeholder="http://localhost:11434/v1"
                    value={textBaseUrl}
                    onChange={(e) => setTextBaseUrl(e.target.value)}
                  />
                </div>
              </details>

              <div className="koma-modal-actions">
                <button type="button" className="act-btn" onClick={() => setActiveModal(null)}>
                  取消 <span className="kbd-hint">Esc</span>
                </button>
                <button type="submit" className="act-btn primary" disabled={savingModel}>
                  {savingModel ? "保存中..." : "保存配置"}
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}

      {/* Modal 2: 管理隐私排除 */}
      {activeModal === "exclusions" ? (
        <div
          className="koma-modal-backdrop"
          role="presentation"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setActiveModal(null);
          }}
        >
          <div className="koma-modal koma-modal-wide" role="dialog" aria-modal="true" aria-labelledby="komaExclTitle">
            <div className="koma-modal-head">
              <h2 id="komaExclTitle" className="koma-modal-title">
                管理隐私排除
              </h2>
              <button
                type="button"
                className="icon-act-btn"
                aria-label="关闭弹窗"
                onClick={() => setActiveModal(null)}
              >
                <X size={14} />
              </button>
            </div>
            <p className="koma-modal-desc" style={{ marginBottom: 14 }}>
              命中以下应用或标题关键词时只记录持续时长，绝不保存窗口标题或发往任何 AI。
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
                          onClick={() => handleRemoveProc(proc)}
                        >
                          ×
                        </button>
                      </span>
                    ))
                  ) : (
                    <span className="index-meta">暂无排除应用</span>
                  )}
                </div>
                <form className="bl-add-row" style={{ marginTop: 8 }} onSubmit={handleAddProc}>
                  <input
                    type="text"
                    className="bl-input"
                    style={{ flex: 1 }}
                    placeholder="添加应用进程名，如 Telegram.exe"
                    value={newProc}
                    onChange={(e) => {
                      setNewProc(e.target.value);
                      if (procError) setProcError("");
                    }}
                  />
                  <button type="submit" className="act-btn">
                    添加
                  </button>
                </form>
                {procError ? <div className="inline-warn">{procError}</div> : null}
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
                          onClick={() => handleRemoveKeyword(kw)}
                        >
                          ×
                        </button>
                      </span>
                    ))
                  ) : (
                    <span className="index-meta">暂无敏感关键词</span>
                  )}
                </div>
                <form className="bl-add-row" style={{ marginTop: 8 }} onSubmit={handleAddKeyword}>
                  <input
                    type="text"
                    className="bl-input"
                    style={{ flex: 1 }}
                    placeholder="添加标题敏感词，如 隐私窗口"
                    value={newKeyword}
                    onChange={(e) => {
                      setNewKeyword(e.target.value);
                      if (keywordError) setKeywordError("");
                    }}
                  />
                  <button type="submit" className="act-btn">
                    添加
                  </button>
                </form>
                {keywordError ? <div className="inline-warn">{keywordError}</div> : null}
              </div>

              <div className="koma-modal-actions">
                <button type="button" className="act-btn primary" onClick={() => setActiveModal(null)}>
                  完成
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {/* Modal 3: AI 使用记录 */}
      {activeModal === "logs" ? (
        <div
          className="koma-modal-backdrop"
          role="presentation"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setActiveModal(null);
          }}
        >
          <div className="koma-modal koma-modal-wide" role="dialog" aria-modal="true" aria-labelledby="komaLogsTitle">
            <div className="koma-modal-head">
              <h2 id="komaLogsTitle" className="koma-modal-title">
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <Sparkles size={15} />
                  <span>{dateInfo.short} AI 使用记录</span>
                </span>
              </h2>
              <button
                type="button"
                className="icon-act-btn"
                aria-label="关闭弹窗"
                onClick={() => setActiveModal(null)}
              >
                <X size={14} />
              </button>
            </div>
            <div className="koma-modal-logs">
              {snapshot.outbound_logs.length === 0 ? (
                <p className="koma-modal-desc" style={{ margin: "8px 0" }}>
                  {dateInfo.short}未发起过任何 AI 请求，所有记录均由本机规则完成。
                </p>
              ) : (
                snapshot.outbound_logs.map((log) => (
                  <div className="plain-row" key={log.id} style={{ flexDirection: "column", gap: 6 }}>
                    <div
                      style={{
                        display: "flex",
                        width: "100%",
                        justifyContent: "space-between",
                        alignItems: "baseline",
                      }}
                    >
                      <span className="plain-row-title">
                        {log.time_range} · {log.model}
                      </span>
                      <span className="index-meta">{log.tokens} tokens</span>
                    </div>
                    <div className="plain-row-sub">{log.result_summary}</div>
                    <details className="frag-details" style={{ width: "100%" }}>
                      <summary>
                        查看发给 AI 的内容（已自动隐藏：{log.redacted_items.join("、") || "无"}）
                      </summary>
                      <pre
                        style={{
                          margin: "6px 0 0",
                          fontSize: 11.5,
                          whiteSpace: "pre-wrap",
                          wordBreak: "break-all",
                          color: "var(--muted)",
                        }}
                      >
                        {log.redacted_payload}
                      </pre>
                    </details>
                  </div>
                ))
              )}
            </div>
            <div className="koma-modal-actions">
              <button type="button" className="act-btn primary" onClick={() => setActiveModal(null)}>
                关闭 <span className="kbd-hint">Esc</span>
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* Modal 4: 云端监控同步 */}
      {activeModal === "cloud" ? (
        <div
          className="koma-modal-backdrop"
          role="presentation"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setActiveModal(null);
          }}
        >
          <div
            className="koma-modal koma-modal-wide"
            role="dialog"
            aria-modal="true"
            aria-labelledby="komaCloudModalTitle"
          >
            <div className="koma-modal-head">
              <h2 id="komaCloudModalTitle" className="koma-modal-title">
                配置云端监控同步
              </h2>
              <button
                type="button"
                className="icon-act-btn"
                aria-label="关闭弹窗"
                onClick={() => setActiveModal(null)}
              >
                <X size={14} />
              </button>
            </div>
            <form className="koma-modal-form" onSubmit={(e) => void handleSaveCloudModal(e)}>
              <div className="s-row" style={{ padding: "8px 0" }}>
                <div className="s-info">
                  <div className="s-title">开启后台异步同步</div>
                  <div className="s-desc">每 30 秒上报在线心跳与电量，每 90 秒增量同步今日时段</div>
                </div>
                <div className="s-ctrl">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={cloudEnabledInput}
                    aria-label="开启后台异步同步"
                    className={`k-switch ${cloudEnabledInput ? "on" : ""}`}
                    onClick={() => setCloudEnabledInput((v) => !v)}
                  />
                </div>
              </div>

              <div className="koma-field-grid">
                <label className="koma-field">
                  <span>云端 Worker 地址</span>
                  <input
                    type="text"
                    placeholder="https://koma-monitor-api.xxx.workers.dev"
                    value={cloudUrlInput}
                    onChange={(e) => setCloudUrlInput(e.target.value)}
                  />
                </label>

                <label className="koma-field">
                  <span>本机显示名称</span>
                  <input
                    type="text"
                    placeholder="如 ThinkBook 16+"
                    value={cloudDeviceNameInput}
                    onChange={(e) => setCloudDeviceNameInput(e.target.value)}
                  />
                </label>
              </div>

              <label className="koma-field">
                <span>
                  {settings.has_cloud_sync_token && !clearCloudToken
                    ? `写入 Token（INGEST_TOKEN，已存 ${settings.cloud_sync_token_hint || "****"}）`
                    : "写入 Token（INGEST_TOKEN，通过本机 DPAPI 加密）"}
                </span>
                <div style={{ display: "flex", gap: 6 }}>
                  <input
                    type="password"
                    placeholder={
                      settings.has_cloud_sync_token && !clearCloudToken
                        ? "留空则保持原 Token 不变"
                        : "粘贴 Cloudflare Worker 配置的 INGEST_TOKEN"
                    }
                    value={cloudTokenInput}
                    onChange={(e) => {
                      setCloudTokenInput(e.target.value);
                      if (e.target.value.trim()) setClearCloudToken(false);
                    }}
                  />
                  {settings.has_cloud_sync_token && !clearCloudToken ? (
                    <button
                      type="button"
                      className="act-btn quiet"
                      style={{ flexShrink: 0 }}
                      onClick={() => {
                        setCloudTokenInput("");
                        setClearCloudToken(true);
                      }}
                    >
                      清除
                    </button>
                  ) : null}
                </div>
              </label>

              <div className="s-row" style={{ padding: "8px 0" }}>
                <div className="s-info">
                  <div className="s-title">同步窗口标题（仍受隐私排除保护）</div>
                  <div className="s-desc">
                    命中黑名单或「仅计时」时段绝不会上报；公开只读视图也会始终隐藏标题
                  </div>
                </div>
                <div className="s-ctrl">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={cloudIncludeTitlesInput}
                    aria-label="同步窗口标题"
                    className={`k-switch ${cloudIncludeTitlesInput ? "on" : ""}`}
                    onClick={() => setCloudIncludeTitlesInput((v) => !v)}
                  />
                </div>
              </div>

              <div className="koma-modal-actions">
                <button type="button" className="act-btn" onClick={() => setActiveModal(null)}>
                  取消 <span className="kbd-hint">Esc</span>
                </button>
                <button type="submit" className="act-btn primary" disabled={savingCloud}>
                  {savingCloud ? "保存中..." : "保存配置"}
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}
    </>
  );
}

import { useEffect, useState, type FormEvent } from "react";
import { Sparkles } from "lucide-react";
import { desktopApi, type UpdateInfo } from "../api/tauri";
import { DOCK_MODES, type DesktopDockMode } from "../components/widgets/types";
import type { AppSnapshot, OutboundPrivacyLevel, PrivacySettingsDto } from "../types/ledger";
import { formatCnDate } from "./format";

interface PrivacyViewProps {
  snapshot: AppSnapshot;
  dockMode: DesktopDockMode;
  onSelectDockMode: (mode: DesktopDockMode) => void;
  onSavePrivacy: (partial: Partial<PrivacySettingsDto>) => Promise<void>;
  onSaveApiKey: (kind: "text" | "vision", apiKey: string) => Promise<void>;
  onRunAiClassifyNow: () => Promise<void>;
  onToast: (msg: string, undo?: (() => void) | null) => void;
  onOpenMenu: () => void;
  navOpen: boolean;
}

const LEVELS: Array<{ id: OutboundPrivacyLevel; title: string; desc: string }> = [
  {
    id: "local_only",
    title: "仅用本地规则",
    desc: "完全离线，仅按你设定的关键词、仓库和域名自动归类。",
  },
  {
    id: "text_only",
    title: "规则 + AI 补充",
    desc: "本地规则无法识别时，请 AI 结合脱敏标题帮忙判断。",
  },
  {
    id: "allow_screenshots",
    title: "规则 + AI + 画面兜底",
    desc: "标题也不清晰时，临时截取画面辅助判断，用完即删。",
  },
];

const RETENTION_OPTIONS: Array<{ days: number; label: string }> = [
  { days: 7, label: "7 天" },
  { days: 30, label: "30 天" },
  { days: 90, label: "90 天" },
  { days: 0, label: "永久保留" },
];

export function PrivacyView({
  snapshot,
  dockMode,
  onSelectDockMode,
  onSavePrivacy,
  onSaveApiKey,
  onRunAiClassifyNow,
  onToast,
  onOpenMenu,
  navOpen,
}: PrivacyViewProps) {
  const { settings } = snapshot;
  const [newProc, setNewProc] = useState("");
  const [inlineMsg, setInlineMsg] = useState("");
  const [appVersion, setAppVersion] = useState("0.2.0");
  const [updateState, setUpdateState] = useState<UpdateInfo | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);

  // AI model form state
  const [textBaseUrl, setTextBaseUrl] = useState(settings.text_model_base_url);
  const [textModelName, setTextModelName] = useState(settings.text_model_name);
  const [textApiKey, setTextApiKey] = useState("");
  const [visionBaseUrl, setVisionBaseUrl] = useState(settings.vision_model_base_url);
  const [visionModelName, setVisionModelName] = useState(settings.vision_model_name);
  const [visionApiKey, setVisionApiKey] = useState("");
  const [savingModel, setSavingModel] = useState(false);
  const [savingKey, setSavingKey] = useState(false);
  const [runningAi, setRunningAi] = useState(false);

  useEffect(() => {
    void desktopApi.getAppVersion().then(setAppVersion).catch(() => {});
  }, []);

  useEffect(() => {
    setTextBaseUrl(settings.text_model_base_url);
    setTextModelName(settings.text_model_name);
    setVisionBaseUrl(settings.vision_model_base_url);
    setVisionModelName(settings.vision_model_name);
  }, [
    settings.text_model_base_url,
    settings.text_model_name,
    settings.vision_model_base_url,
    settings.vision_model_name,
  ]);

  const procs = settings.blacklist_processes;
  const dateInfo = formatCnDate(snapshot.summary.date);
  const isAiMode = settings.outbound_level !== "local_only";
  const isVisionMode = settings.outbound_level === "allow_screenshots";
  const aiDescEnabled = Boolean(settings.ai_descriptions_enabled);
  const showAiLogsSection = isAiMode || snapshot.outbound_logs.length > 0;

  const modelDirty =
    textBaseUrl.trim() !== settings.text_model_base_url ||
    textModelName.trim() !== settings.text_model_name ||
    (isVisionMode &&
      (visionBaseUrl.trim() !== settings.vision_model_base_url ||
        visionModelName.trim() !== settings.vision_model_name));

  const handleApplyOllamaPreset = () => {
    const url = "http://localhost:11434/v1";
    const model = "qwen2.5:7b";
    setTextBaseUrl(url);
    setTextModelName(model);
    setSavingModel(true);
    void onSavePrivacy({
      text_model_base_url: url,
      text_model_name: model,
    })
      .then(() => onToast("已切换为本地 Ollama（qwen2.5:7b）", null))
      .finally(() => setSavingModel(false));
  };

  const handleSaveModelConfig = (e: FormEvent) => {
    e.preventDefault();
    setSavingModel(true);
    void onSavePrivacy({
      text_model_base_url: textBaseUrl.trim(),
      text_model_name: textModelName.trim(),
      ...(isVisionMode
        ? {
            vision_model_base_url: visionBaseUrl.trim(),
            vision_model_name: visionModelName.trim(),
          }
        : {}),
    })
      .then(() => onToast("已保存 AI 模型配置", null))
      .finally(() => setSavingModel(false));
  };

  const handleSaveKey = (kind: "text" | "vision", value: string) => {
    const trimmed = value.trim();
    if (!trimmed) return;
    setSavingKey(true);
    void onSaveApiKey(kind, trimmed)
      .then(() => {
        if (kind === "text") setTextApiKey("");
        else setVisionApiKey("");
        onToast(kind === "text" ? "已安全保存模型密钥" : "已安全保存视觉模型密钥", null);
      })
      .finally(() => setSavingKey(false));
  };

  const handleClearKey = (kind: "text" | "vision") => {
    setSavingKey(true);
    void onSaveApiKey(kind, "")
      .then(() => {
        if (kind === "text") setTextApiKey("");
        else setVisionApiKey("");
        onToast("已清除已保存的密钥", null);
      })
      .finally(() => setSavingKey(false));
  };

  const handleRunClassify = () => {
    setRunningAi(true);
    void onRunAiClassifyNow()
      .then(() => onToast("已完成待归类片段整理", null))
      .catch(() => onToast("整理失败，请检查模型地址与密钥配置", null))
      .finally(() => setRunningAi(false));
  };

  const handleAddProc = (e: FormEvent) => {
    e.preventDefault();
    const val = newProc.trim();
    if (!val) return;
    if (procs.some((p) => p.toLowerCase() === val.toLowerCase())) {
      setInlineMsg(`「${val}」已在隐藏列表中`);
      return;
    }
    setInlineMsg("");
    const prev = [...procs];
    const next = [...procs, val];
    setNewProc("");
    void onSavePrivacy({ blacklist_processes: next }).then(() => {
      onToast(`已将「${val}」设为隐藏内容`, () => {
        void onSavePrivacy({ blacklist_processes: prev }).then(() => {
          onToast(`已撤销添加「${val}」`, null);
        });
      });
    });
  };

  const handleRemoveProc = (target: string) => {
    const prev = [...procs];
    const next = procs.filter((p) => p !== target);
    setInlineMsg("");
    void onSavePrivacy({ blacklist_processes: next }).then(() => {
      onToast(`已将「${target}」移出隐藏列表`, () => {
        void onSavePrivacy({ blacklist_processes: prev }).then(() => {
          onToast(`已恢复隐藏应用「${target}」`, null);
        });
      });
    });
  };

  const handleCheckUpdate = () => {
    setCheckingUpdate(true);
    void desktopApi
      .checkForUpdate()
      .then((info) => setUpdateState(info))
      .finally(() => setCheckingUpdate(false));
  };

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

      {/* Section 1: 自动归类方式 */}
      <div className="group-head">
        <span>自动归类方式</span>
      </div>
      <div className="privacy-levels" style={{ marginTop: 12 }}>
        {LEVELS.map((l) => (
          <button
            key={l.id}
            type="button"
            className={`priv-opt ${settings.outbound_level === l.id ? "active" : ""}`}
            onClick={() => void onSavePrivacy({ outbound_level: l.id })}
          >
            <strong>{l.title}</strong>
            <span>{l.desc}</span>
          </button>
        ))}
      </div>

      {isAiMode ? (
        <div className="settings-card">
          <div className="settings-card-head">
            <div>
              <div className="settings-card-title">AI 模型连接</div>
              <div className="settings-card-sub">
                支持本地 Ollama 或任意 OpenAI 兼容接口，仅在需要补充归类时调用。
              </div>
            </div>
            <button
              type="button"
              className="act-btn"
              disabled={savingModel}
              onClick={handleApplyOllamaPreset}
            >
              填入本地 Ollama
            </button>
          </div>

          <form className="settings-form" onSubmit={handleSaveModelConfig}>
            <div className="koma-field-grid">
              <label className="koma-field">
                <span>接口地址（Base URL）</span>
                <input
                  type="text"
                  placeholder="http://localhost:11434/v1"
                  value={textBaseUrl}
                  onChange={(e) => setTextBaseUrl(e.target.value)}
                />
              </label>
              <label className="koma-field">
                <span>模型名称</span>
                <input
                  type="text"
                  placeholder="qwen2.5:7b 或 deepseek-chat"
                  value={textModelName}
                  onChange={(e) => setTextModelName(e.target.value)}
                />
              </label>
            </div>

            {isVisionMode ? (
              <div className="koma-field-grid">
                <label className="koma-field">
                  <span>画面模型地址（留空则复用上方）</span>
                  <input
                    type="text"
                    placeholder="可选，OpenAI 兼容视觉接口"
                    value={visionBaseUrl}
                    onChange={(e) => setVisionBaseUrl(e.target.value)}
                  />
                </label>
                <label className="koma-field">
                  <span>画面模型名称</span>
                  <input
                    type="text"
                    placeholder="如 qwen2.5-vl 或 gpt-4o-mini"
                    value={visionModelName}
                    onChange={(e) => setVisionModelName(e.target.value)}
                  />
                </label>
              </div>
            ) : null}

            <div className="settings-inline-actions">
              <button
                type="submit"
                className={`act-btn ${modelDirty ? "primary" : ""}`}
                disabled={savingModel || !modelDirty}
              >
                {savingModel ? "保存中..." : "保存模型配置"}
              </button>
            </div>
          </form>

          <div className="settings-divider" />

          <div className="settings-key-block">
            <div className="settings-key-head">
              <span className="settings-field-label">API Key（本地 Ollama 可留空）</span>
              {settings.has_text_api_key ? (
                <span className="key-saved-badge">
                  已保存 {settings.text_api_key_hint || "****"}
                </span>
              ) : null}
            </div>
            <div className="settings-key-row">
              <input
                type="password"
                className="settings-input"
                autoComplete="off"
                placeholder={
                  settings.has_text_api_key
                    ? "输入新密钥以替换已保存密钥"
                    : "粘贴 API Key（使用系统加密保存）"
                }
                value={textApiKey}
                onChange={(e) => setTextApiKey(e.target.value)}
              />
              <button
                type="button"
                className="act-btn"
                disabled={savingKey || !textApiKey.trim()}
                onClick={() => handleSaveKey("text", textApiKey)}
              >
                保存密钥
              </button>
              {settings.has_text_api_key ? (
                <button
                  type="button"
                  className="act-btn danger-quiet"
                  disabled={savingKey}
                  onClick={() => handleClearKey("text")}
                >
                  清除
                </button>
              ) : null}
            </div>
          </div>

          {isVisionMode ? (
            <div className="settings-key-block" style={{ marginTop: 10 }}>
              <div className="settings-key-head">
                <span className="settings-field-label">画面模型 API Key（可选）</span>
                {settings.has_vision_api_key ? (
                  <span className="key-saved-badge">
                    已保存 {settings.vision_api_key_hint || "****"}
                  </span>
                ) : null}
              </div>
              <div className="settings-key-row">
                <input
                  type="password"
                  className="settings-input"
                  autoComplete="off"
                  placeholder="留空则共用上方密钥"
                  value={visionApiKey}
                  onChange={(e) => setVisionApiKey(e.target.value)}
                />
                <button
                  type="button"
                  className="act-btn"
                  disabled={savingKey || !visionApiKey.trim()}
                  onClick={() => handleSaveKey("vision", visionApiKey)}
                >
                  保存密钥
                </button>
                {settings.has_vision_api_key ? (
                  <button
                    type="button"
                    className="act-btn danger-quiet"
                    disabled={savingKey}
                    onClick={() => handleClearKey("vision")}
                  >
                    清除
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}

          <div className="settings-divider" />

          <div className="settings-toggle-row">
            <div>
              <div className="settings-card-title">AI 生成条目描述</div>
              <div className="settings-card-sub">
                为归类后的时间段补充一句简短概括，方便事后回顾当时在做什么。
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={aiDescEnabled}
              className={`koma-switch ${aiDescEnabled ? "on" : ""}`}
              onClick={() => void onSavePrivacy({ ai_descriptions_enabled: !aiDescEnabled })}
            >
              <span className="koma-switch-thumb" />
            </button>
          </div>

          <div className="settings-divider" />

          <div className="settings-toggle-row">
            <div>
              <div className="settings-card-title">整理当前待归类记录</div>
              <div className="settings-card-sub">
                立即用当前模型尝试归类还未确认的时间片段。
              </div>
            </div>
            <button
              type="button"
              className="act-btn"
              disabled={runningAi}
              onClick={handleRunClassify}
            >
              <Sparkles size={13} />
              <span>{runningAi ? "整理中..." : "立即整理待归类"}</span>
            </button>
          </div>
        </div>
      ) : null}

      {/* Section 2: 隐私与保留期 */}
      <div className="group-head" style={{ marginTop: 26 }}>
        <span>隐私与保留期</span>
      </div>

      <div className="settings-subblock">
        <div className="settings-subblock-head">
          <div>
            <div className="plain-row-title">隐藏内容的应用</div>
            <div className="plain-row-sub">
              使用这些应用时仅记录时长，绝不保存窗口标题与具体内容。
            </div>
          </div>
          <span className="index-meta">{procs.length} 项</span>
        </div>

        <div className="chip-row" style={{ marginTop: 10 }}>
          {procs.length > 0 ? (
            procs.map((b) => (
              <span className="subtle-chip" key={b}>
                <span>{b}</span>
                <button
                  type="button"
                  aria-label={`移除 ${b}`}
                  title={`移除 ${b}`}
                  onClick={() => handleRemoveProc(b)}
                >
                  ×
                </button>
              </span>
            ))
          ) : (
            <span className="index-meta">暂未添加隐藏内容的应用</span>
          )}
        </div>

        <form className="bl-add-row" onSubmit={handleAddProc}>
          <input
            id="blInput"
            className="bl-input"
            type="text"
            placeholder="例如：Telegram.exe、WeChat.exe"
            aria-label="添加隐藏内容的应用"
            value={newProc}
            onChange={(e) => {
              setNewProc(e.target.value);
              if (inlineMsg) setInlineMsg("");
            }}
          />
          <button type="submit" className="act-btn">
            添加应用
          </button>
        </form>
        {inlineMsg ? (
          <div className="bl-inline-msg" id="blMsg" role="alert">
            {inlineMsg}
          </div>
        ) : null}
      </div>

      <div className="plain-row" style={{ alignItems: "center", flexWrap: "wrap" }}>
        <div>
          <div className="plain-row-title">明细保留时长</div>
          <div className="plain-row-sub">超过保留期的细粒度窗口记录会自动清理，每日汇总仍会保留。</div>
        </div>
        <div className="view-seg" role="radiogroup" aria-label="明细保留时长">
          {RETENTION_OPTIONS.map((opt) => (
            <button
              key={opt.days}
              type="button"
              role="radio"
              aria-checked={settings.retention_days === opt.days}
              className={`seg-btn ${settings.retention_days === opt.days ? "active" : ""}`}
              onClick={() =>
                void onSavePrivacy({ retention_days: opt.days }).then(() =>
                  onToast(`明细保留时长已设为「${opt.label}」`, null)
                )
              }
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {/* Section 3: 桌面浮窗 */}
      <div className="group-head" style={{ marginTop: 28 }}>
        <span>桌面浮窗</span>
        <span className="sum">快捷键 Alt + D 随时显隐</span>
      </div>
      <div className="privacy-levels" style={{ marginTop: 12, marginBottom: 10 }}>
        {DOCK_MODES.map((m) => (
          <button
            key={m.id}
            type="button"
            className={`priv-opt ${dockMode === m.id ? "active" : ""}`}
            onClick={() => onSelectDockMode(m.id)}
          >
            <strong>{m.label}</strong>
            <span>{m.shortDesc}</span>
          </button>
        ))}
      </div>

      {/* Section 4: 关于与更新 */}
      <div className="group-head" style={{ marginTop: 28 }}>
        <span>关于与更新</span>
        <span className="sum">v{appVersion}</span>
      </div>
      <div className="plain-row" style={{ alignItems: "center", flexWrap: "wrap" }}>
        <div>
          <div className="plain-row-title">Koma 桌面时间账本</div>
          <div className="plain-row-sub">
            {updateState?.available
              ? `发现新版本 v${updateState.version}${updateState.body ? ` · ${updateState.body}` : ""}`
              : updateState
                ? "当前已是最新版本"
                : `当前版本 v${appVersion}`}
          </div>
        </div>
        <div className="drawer-actions">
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
          ) : null}
        </div>
      </div>

      {/* Collapsed AI Call Records (2A) */}
      {showAiLogsSection ? (
        <details className="frag-details settings-ai-logs">
          <summary>
            <span>
              AI 调用记录（{dateInfo.short} 共 {snapshot.outbound_logs.length} 次）
            </span>
          </summary>
          {snapshot.outbound_logs.length === 0 ? (
            <div className="plain-row-sub" style={{ padding: "4px 0" }}>
              {dateInfo.short} 全部记录均由本地规则完成，未调用外部 AI。
            </div>
          ) : (
            <div className="plain-list">
              {snapshot.outbound_logs.map((log) => (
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
                    <span className="index-meta">
                      {log.tokens} tokens · ¥{log.estimated_cost_cny.toFixed(4)}
                    </span>
                  </div>
                  <div className="plain-row-sub">{log.result_summary}</div>
                  <details className="frag-details" style={{ width: "100%" }}>
                    <summary>
                      查看发给 AI 的内容（已自动隐藏：{log.redacted_items.join("、") || "敏感信息"}）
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
              ))}
            </div>
          )}
        </details>
      ) : null}
    </>
  );
}

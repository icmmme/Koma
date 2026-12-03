import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { X } from "lucide-react";
import type { PlanDto } from "../types/ledger";

export type ActionMenuItem =
  | {
      type: "item";
      id: string;
      label: string;
      icon?: ReactNode;
      shortcut?: string;
      active?: boolean;
      danger?: boolean;
      disabled?: boolean;
      onSelect: () => void;
    }
  | { type: "divider" }
  | { type: "label"; text: string };

interface ActionMenuProps {
  open: boolean;
  x: number;
  y: number;
  items: ActionMenuItem[];
  onClose: () => void;
}

export function ActionMenu({ open, x, y, items, onClose }: ActionMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState({ left: x, top: y });

  useLayoutEffect(() => {
    if (!open || !menuRef.current) return;
    const rect = menuRef.current.getBoundingClientRect();
    const pad = 8;
    const left = Math.max(pad, Math.min(x, window.innerWidth - rect.width - pad));
    const top = Math.max(pad, Math.min(y, window.innerHeight - rect.height - pad));
    setPos({ left, top });
  }, [open, x, y, items]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    const onWindowChange = () => onClose();

    window.addEventListener("mousedown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onWindowChange);
    window.addEventListener("scroll", onWindowChange, true);
    return () => {
      window.removeEventListener("mousedown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onWindowChange);
      window.removeEventListener("scroll", onWindowChange, true);
    };
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      ref={menuRef}
      role="menu"
      className="koma-menu"
      style={{ left: `${pos.left}px`, top: `${pos.top}px` }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {items.map((item, idx) => {
        if (item.type === "divider") {
          return <div key={`div-${idx}`} className="koma-menu-divider" />;
        }
        if (item.type === "label") {
          return (
            <div key={`lbl-${idx}`} className="koma-menu-label">
              {item.text}
            </div>
          );
        }
        return (
          <button
            key={item.id}
            type="button"
            role="menuitem"
            disabled={item.disabled}
            className={`koma-menu-item ${item.danger ? "danger" : ""} ${
              item.active ? "active" : ""
            }`}
            onClick={() => {
              onClose();
              item.onSelect();
            }}
          >
            <span className="koma-menu-item-left">
              {item.icon ? <span className="koma-menu-icon">{item.icon}</span> : null}
              <span>{item.label}</span>
            </span>
            {item.shortcut ? <span className="koma-menu-shortcut">{item.shortcut}</span> : null}
          </button>
        );
      })}
    </div>
  );
}

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: string;
  confirmLabel?: string;
  danger?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel = "确认删除",
  danger = true,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onCancel();
      } else if (e.key === "Enter") {
        const ae = document.activeElement as HTMLElement | null;
        if (ae && ae.dataset.dialogCancel === "true") return;
        e.preventDefault();
        e.stopPropagation();
        onConfirm();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, onConfirm, onCancel]);

  if (!open) return null;

  return (
    <div
      className="koma-modal-backdrop"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <div className="koma-modal" role="alertdialog" aria-modal="true" aria-labelledby="komaConfirmTitle">
        <div className="koma-modal-head">
          <h2 id="komaConfirmTitle" className="koma-modal-title">
            {title}
          </h2>
          <button
            type="button"
            className="icon-act-btn"
            aria-label="关闭弹窗"
            onClick={onCancel}
          >
            <X size={14} />
          </button>
        </div>
        <p className="koma-modal-desc">{description}</p>
        <div className="koma-modal-actions">
          <button
            type="button"
            data-dialog-cancel="true"
            className="act-btn"
            onClick={onCancel}
          >
            取消 <span className="kbd-hint">Esc</span>
          </button>
          <button
            type="button"
            className={danger ? "koma-btn-danger" : "act-btn primary"}
            autoFocus
            onClick={onConfirm}
          >
            {confirmLabel} <span className="kbd-hint">↵</span>
          </button>
        </div>
      </div>
    </div>
  );
}

interface PlanEditorDialogProps {
  open: boolean;
  initialPlan: PlanDto | null;
  onSave: (payload: {
    id?: string;
    name: string;
    description: string;
    keywords: string[];
    repos: string[];
    domains: string[];
    daily_target_ms?: number | null;
  }) => Promise<void>;
  onClose: () => void;
}

function splitCsv(s: string): string[] {
  return s
    .split(/[,，\n]/)
    .map((x) => x.trim())
    .filter(Boolean);
}

export function PlanEditorDialog({ open, initialPlan, onSave, onClose }: PlanEditorDialogProps) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [keywordsText, setKeywordsText] = useState("");
  const [sourcesText, setSourcesText] = useState("");
  const [dailyTargetMinText, setDailyTargetMinText] = useState("");
  const [saving, setSaving] = useState(false);
  const nameRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setName(initialPlan?.name ?? "");
    setDescription(initialPlan?.description ?? "");
    setKeywordsText((initialPlan?.keywords ?? []).join(", "));
    setSourcesText([...(initialPlan?.repos ?? []), ...(initialPlan?.domains ?? [])].join(", "));
    setDailyTargetMinText(
      initialPlan?.daily_target_ms && initialPlan.daily_target_ms > 0
        ? String(Math.round(initialPlan.daily_target_ms / 60_000))
        : ""
    );
    setSaving(false);
    window.requestAnimationFrame(() => nameRef.current?.focus());
  }, [open, initialPlan]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, onClose]);

  if (!open) return null;

  const isEdit = Boolean(initialPlan);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || saving) return;
    const sourceParts = splitCsv(sourcesText);
    const repos = sourceParts.filter((p) => !p.includes("."));
    const domains = sourceParts.filter((p) => p.includes("."));
    const parsedMins = Number(dailyTargetMinText.trim());
    const daily_target_ms =
      dailyTargetMinText.trim() !== "" && Number.isFinite(parsedMins) && parsedMins > 0
        ? Math.round(parsedMins) * 60_000
        : null;
    setSaving(true);
    void onSave({
      ...(initialPlan ? { id: initialPlan.id } : {}),
      name: trimmed,
      description: description.trim(),
      keywords: splitCsv(keywordsText),
      repos,
      domains,
      daily_target_ms,
    }).finally(() => setSaving(false));
  };

  return (
    <div
      className="koma-modal-backdrop"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="koma-modal koma-modal-wide" role="dialog" aria-modal="true" aria-labelledby="komaPlanTitle">
        <div className="koma-modal-head">
          <h2 id="komaPlanTitle" className="koma-modal-title">
            {isEdit ? `编辑目标「${initialPlan?.name}」` : "新建目标账目"}
          </h2>
          <button
            type="button"
            className="icon-act-btn"
            aria-label="关闭弹窗"
            onClick={onClose}
          >
            <X size={14} />
          </button>
        </div>

        <form className="koma-modal-form" onSubmit={handleSubmit}>
          <label className="koma-field">
            <span>目标名称</span>
            <input
              ref={nameRef}
              type="text"
              placeholder="例如：个人产品、面试准备"
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
            />
          </label>

          <label className="koma-field">
            <span>简短说明（可选）</span>
            <input
              type="text"
              placeholder="用于识别该目标的工作范围"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </label>

          <div className="koma-field-grid">
            <label className="koma-field">
              <span>关键词（逗号分隔）</span>
              <input
                type="text"
                placeholder="如 rust, sqlite, 面试"
                value={keywordsText}
                onChange={(e) => setKeywordsText(e.target.value)}
              />
            </label>

            <label className="koma-field">
              <span>仓库名 / 域名</span>
              <input
                type="text"
                placeholder="如 Timanage, docs.rs"
                value={sourcesText}
                onChange={(e) => setSourcesText(e.target.value)}
              />
            </label>
          </div>

          <label className="koma-field">
            <span>每日参考投入（分钟，可选）</span>
            <input
              type="number"
              min={0}
              max={1440}
              step={15}
              placeholder="例如：120（即 2 小时），留空则不设目标"
              value={dailyTargetMinText}
              onChange={(e) => setDailyTargetMinText(e.target.value)}
            />
          </label>

          <div className="koma-modal-actions">
            <button type="button" className="act-btn" onClick={onClose}>
              取消 <span className="kbd-hint">Esc</span>
            </button>
            <button type="submit" className="act-btn primary" disabled={!name.trim() || saving}>
              {saving ? "保存中..." : isEdit ? "保存修改" : "创建目标"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

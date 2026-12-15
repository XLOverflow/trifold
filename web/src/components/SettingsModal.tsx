import { useCallback, useEffect, useRef, useState } from 'react';
import { Minus, Plus, RefreshCw, X } from 'lucide-react';
import type { UpdateSettingsInput } from '../../../shared/interfaces.ts';
import {
  HARNESSES,
  PERMISSION_MODES,
  REASONING_EFFORTS,
  type Goal,
  type PermissionMode,
  type ReasoningEffort,
} from '../../../shared/types.ts';
import type { HealthResponse } from '../lib/api.ts';
import { getHarnessShortName } from '../lib/layout.ts';

const MIN_AUTO_SPAWNS = 0;
const MAX_AUTO_SPAWNS = 20;

const PERMISSION_MODE_META: Record<PermissionMode, { label: string; title: string }> = {
  'workspace-write': {
    label: '工作区沙盒',
    title: '限制在工作区沙盒内执行（Codex workspace-write / AGY --sandbox / Claude Code 沙箱），规划类调用始终只读。Claude Code 的限制只覆盖 Shell 命令和内置文件工具，不含 hooks 和 MCP，且仅支持 macOS，其他系统会拒绝启动',
  },
  'full-access': {
    label: '完全权限',
    title: '跳过沙盒与命令审批（Codex --dangerously-bypass-approvals-and-sandbox / AGY 无 --sandbox / Claude Code 不启用沙箱），允许调用本机 gh / Keychain / 浏览器等；规划类调用仍保持只读',
  },
};

interface SettingsModalProps {
  open: boolean;
  onClose: () => void;
  health: HealthResponse | null;
  healthError: string | null;
  refreshingHealth: boolean;
  onRefreshHealth: () => Promise<void>;
  goal: Goal | null;
  autoSpawnedCount: number;
  onUpdateSettings: (body: UpdateSettingsInput) => Promise<void>;
  onUpdateMaxAutoSpawns: (goalId: string, maxAutoSpawns: number) => Promise<void>;
}

function clampAutoSpawns(value: number): number {
  return Math.min(MAX_AUTO_SPAWNS, Math.max(MIN_AUTO_SPAWNS, Math.round(value)));
}

export function SettingsModal({
  open,
  onClose,
  health,
  healthError,
  refreshingHealth,
  onRefreshHealth,
  goal,
  autoSpawnedCount,
  onUpdateSettings,
  onUpdateMaxAutoSpawns,
}: SettingsModalProps) {
  const [savingSettings, setSavingSettings] = useState(false);
  const [savingLimit, setSavingLimit] = useState(false);
  const [draftLimit, setDraftLimit] = useState(String(goal?.maxAutoSpawns ?? 4));
  const limitInputRef = useRef<HTMLInputElement | null>(null);
  const wheelTimerRef = useRef<number | null>(null);
  const pendingWheelValueRef = useRef<number | null>(null);

  const harnesses = HARNESSES.map(kind => ({
    kind, label: getHarnessShortName(kind), info: health?.harnesses.find(h => h.kind === kind),
  }));
  const settingsBusy = savingSettings || refreshingHealth;
  const defaultEffort: ReasoningEffort = health?.settings?.defaultEffort ?? 'high';
  const defaultModels = health?.settings?.defaultModels ?? {};
  const permissionMode: PermissionMode = health?.settings?.permissionMode ?? 'workspace-write';
  const modelHarnesses = harnesses.filter(({ kind, info }) => (info?.models?.length ?? 0) > 0 || Boolean(defaultModels[kind]));
  const goalDisabled = !goal || goal.archived || savingLimit;

  useEffect(() => {
    if (goal) setDraftLimit(String(goal.maxAutoSpawns));
  }, [goal?.id, goal?.maxAutoSpawns, open]);

  const commitMaxAutoSpawns = useCallback(
    async (raw: number) => {
      if (!goal || goal.archived) return;
      const next = clampAutoSpawns(raw);
      setDraftLimit(String(next));
      if (next === goal.maxAutoSpawns) return;
      setSavingLimit(true);
      try {
        await onUpdateMaxAutoSpawns(goal.id, next);
      } catch {
        setDraftLimit(String(goal.maxAutoSpawns));
      } finally {
        setSavingLimit(false);
      }
    },
    [goal, onUpdateMaxAutoSpawns],
  );

  const flushPendingWheel = useCallback(() => {
    if (wheelTimerRef.current !== null) {
      window.clearTimeout(wheelTimerRef.current);
      wheelTimerRef.current = null;
    }
    const pending = pendingWheelValueRef.current;
    pendingWheelValueRef.current = null;
    if (pending !== null) void commitMaxAutoSpawns(pending);
  }, [commitMaxAutoSpawns]);

  useEffect(() => {
    return () => {
      if (wheelTimerRef.current !== null) {
        window.clearTimeout(wheelTimerRef.current);
        wheelTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const el = limitInputRef.current;
    if (!open || !el || !goal || goal.archived) return;
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY === 0) return;
      e.preventDefault();
      const base = pendingWheelValueRef.current ?? Number.parseInt(el.value, 10);
      const current = Number.isFinite(base) ? base : goal.maxAutoSpawns;
      const next = clampAutoSpawns(current + (e.deltaY < 0 ? 1 : -1));
      pendingWheelValueRef.current = next;
      setDraftLimit(String(next));
      if (wheelTimerRef.current !== null) window.clearTimeout(wheelTimerRef.current);
      wheelTimerRef.current = window.setTimeout(() => {
        wheelTimerRef.current = null;
        const target = pendingWheelValueRef.current;
        pendingWheelValueRef.current = null;
        if (target !== null) void commitMaxAutoSpawns(target);
      }, 220);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [open, goal, commitMaxAutoSpawns]);

  if (!open) return null;

  const handleSaveSettings = async (body: UpdateSettingsInput) => {
    if (savingSettings) return;
    setSavingSettings(true);
    try {
      await onUpdateSettings(body);
    } finally {
      setSavingSettings(false);
    }
  };

  const handleCommitDraft = () => {
    if (!goal) return;
    flushPendingWheel();
    const trimmed = draftLimit.trim();
    if (!trimmed) {
      setDraftLimit(String(goal.maxAutoSpawns));
      return;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) {
      setDraftLimit(String(goal.maxAutoSpawns));
      return;
    }
    void commitMaxAutoSpawns(parsed);
  };

  const handleStep = (delta: number) => {
    if (!goal || goalDisabled) return;
    if (wheelTimerRef.current !== null) {
      window.clearTimeout(wheelTimerRef.current);
      wheelTimerRef.current = null;
      pendingWheelValueRef.current = null;
    }
    const parsed = Number.parseInt(draftLimit, 10);
    const base = Number.isFinite(parsed) ? parsed : goal.maxAutoSpawns;
    void commitMaxAutoSpawns(base + delta);
  };

  const handleClose = () => {
    flushPendingWheel();
    onClose();
  };

  const parsedDraft = Number.parseInt(draftLimit, 10);
  const currentNumeric = Number.isFinite(parsedDraft) ? parsedDraft : (goal?.maxAutoSpawns ?? 4);

  return (
    <div
      className="tf-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="设置"
      onClick={(e) => {
        if (e.target === e.currentTarget) handleClose();
      }}
    >
      <div className="tf-modal" style={{ maxWidth: 460 }}>
        {/* Header */}
        <div
          style={{
            padding: '14px 18px',
            borderBottom: '1px solid var(--color-border)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
          }}
        >
          <h2 style={{ margin: 0, fontSize: 'var(--text-lead)', fontWeight: 600 }}>
            设置
          </h2>
          <button
            type="button"
            className="tf-icon-btn"
            onClick={handleClose}
            aria-label="关闭窗口"
          >
            <X size={16} />
          </button>
        </div>

        {/* Body */}
        <div
          style={{
            padding: '8px 18px',
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
            overflowY: 'auto',
          }}
        >
          <section className="tf-settings-section" aria-label="本地执行器" style={{ gap: 8 }}>
            <div className="tf-settings-label-row">
              <span className="tf-settings-heading">本地执行器</span>
              <button
                type="button"
                className="tf-btn tf-btn-sm"
                aria-label="重新检测执行器"
                aria-busy={refreshingHealth}
                disabled={settingsBusy}
                onClick={() => void onRefreshHealth()}
              >
                <RefreshCw size={13} className={refreshingHealth ? 'animate-spin' : ''} />
                重新检测
              </button>
            </div>
            {healthError && (
              <div role="alert" title={healthError} style={{ fontSize: 'var(--text-caption)' }}>
                {health ? '检测失败，以下为上次结果。' : '检测失败，请检查后端连接后重试。'}
              </div>
            )}
            {harnesses.map(({ kind, label, info }) => (
              <div
                key={kind}
                style={{ fontSize: 'var(--text-caption)', lineHeight: 'var(--leading-caption)', color: 'var(--color-muted)' }}
              >
                <div className="tf-settings-label-row">
                  <span className="tf-settings-label">{label}</span>
                  <span className="tf-mono tf-clamp-1" title={info?.version ?? undefined} style={{ marginRight: 'auto' }}>
                    {info?.version}
                  </span>
                  <span style={{ flexShrink: 0, color: info?.available ? 'var(--color-ink)' : undefined }}>
                    {info ? (info.available ? '就绪' : '离线') : refreshingHealth ? '检测中' : '未知'}
                  </span>
                </div>
                {info?.available ? (
                  <div className="tf-mono tf-clamp-1" title={info.binaryPath ?? undefined}>
                    {info.binaryPath}
                  </div>
                ) : info && (
                  <div title={info.detail}>
                    安装 {label} CLI，或设置 <code>TRIFOLD_{kind.toUpperCase()}_BIN</code>
                  </div>
                )}
              </div>
            ))}
          </section>

          <section
            className="tf-settings-section"
            style={{ gap: 8, paddingTop: 10, borderTop: '1px solid var(--color-border)' }}
            aria-label="全局默认配置"
          >
            <div className="tf-settings-label-row">
              <span className="tf-settings-heading">全局默认</span>
              <label
                title="加载你自己的 hooks、插件、MCP、全局说明和自动记忆，会增加 Token 用量。项目内的配置始终加载。"
                style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 'var(--text-caption)' }}
              >
                <input
                  type="checkbox"
                  disabled={settingsBusy || !health?.settings}
                  checked={health?.settings?.claudeUserConfig ?? false}
                  onChange={(e) => void handleSaveSettings({ claudeUserConfig: e.target.checked })}
                />
                <span>Claude 加载个人配置</span>
              </label>
            </div>

            <div className="tf-settings-field">
              <div className="tf-settings-label-row">
                <span className="tf-settings-label">默认思考强度</span>
                <span className="tf-mono" style={{ fontSize: 'var(--text-caption)', color: 'var(--color-muted)' }}>
                  {defaultEffort}
                </span>
              </div>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(4, 1fr)',
                  gap: 6,
                }}
                role="group"
                aria-label="默认思考强度"
              >
                {REASONING_EFFORTS.map((level) => {
                  const active = defaultEffort === level;
                  return (
                    <button
                      key={level}
                      type="button"
                      disabled={settingsBusy}
                      aria-pressed={active}
                      onClick={() => void handleSaveSettings({ defaultEffort: level })}
                      className={active ? 'tf-btn tf-btn-sm tf-btn-primary tf-mono' : 'tf-btn tf-btn-sm tf-mono'}
                      style={{ width: '100%' }}
                    >
                      {level}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="tf-settings-field">
              <div className="tf-settings-label-row">
                <span className="tf-settings-label">执行权限</span>
                <span className="tf-mono" style={{ fontSize: 'var(--text-caption)', color: 'var(--color-muted)' }}>
                  {permissionMode}
                </span>
              </div>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(2, 1fr)',
                  gap: 6,
                }}
                role="group"
                aria-label="执行权限"
              >
                {PERMISSION_MODES.map((mode) => {
                  const active = permissionMode === mode;
                  const meta = PERMISSION_MODE_META[mode];
                  return (
                    <button
                      key={mode}
                      type="button"
                      disabled={settingsBusy}
                      aria-pressed={active}
                      title={meta.title}
                      onClick={() => void handleSaveSettings({ permissionMode: mode })}
                      className={active ? 'tf-btn tf-btn-sm tf-btn-primary' : 'tf-btn tf-btn-sm'}
                      style={{ width: '100%' }}
                    >
                      {meta.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {modelHarnesses.length > 0 && (
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
                  gap: 8,
                }}
              >
                {modelHarnesses.map(({ kind, label, info }) => {
                  const models = info?.models ?? [];
                  const current = defaultModels[kind] ?? '';
                  return (
                    <label key={kind} className="tf-settings-field" style={{ minWidth: 0 }}>
                      <span className="tf-settings-label" style={{ fontSize: 'var(--text-caption)' }}>{label} 默认模型</span>
                      <select
                        className="tf-select tf-mono"
                        style={{ width: '100%', minWidth: 0 }}
                        disabled={settingsBusy}
                        value={current}
                        onChange={(e) =>
                          void handleSaveSettings({
                            defaultModels: { [kind]: e.target.value || null },
                          })
                        }
                      >
                        <option value="">自动（CLI 默认）</option>
                        {models.map((m) => (
                          <option key={m} value={m}>
                            {m}
                          </option>
                        ))}
                        {current && !models.includes(current) && (
                          <option value={current}>{current}</option>
                        )}
                      </select>
                    </label>
                  );
                })}
              </div>
            )}
          </section>

          {goal && (
            <section
              className="tf-settings-section"
              style={{ gap: 8, paddingTop: 10, borderTop: '1px solid var(--color-border)' }}
              aria-label="当前目标配置"
            >
              <div className="tf-settings-label-row">
                <span className="tf-settings-heading">当前目标</span>
                <span
                  className="tf-clamp-1"
                  title={goal.title}
                  style={{ fontSize: 'var(--text-caption)', color: 'var(--color-muted)', maxWidth: 260 }}
                >
                  {goal.title}
                </span>
              </div>

              <div className="tf-settings-field">
                <div className="tf-settings-label-row">
                  <label htmlFor="settings-max-auto-spawns" className="tf-settings-label">
                    Agent 自动派生上限
                  </label>
                  <span
                    className="tf-mono tf-tabular"
                    style={{ fontSize: 'var(--text-caption)', color: 'var(--color-muted)' }}
                  >
                    已派生 {autoSpawnedCount} / {goal.maxAutoSpawns}
                  </span>
                </div>

                <div className="tf-stepper">
                  <button
                    type="button"
                    className="tf-btn tf-btn-sm"
                    disabled={goalDisabled || currentNumeric <= MIN_AUTO_SPAWNS}
                    onClick={() => handleStep(-1)}
                    aria-label="减少自动派生上限"
                  >
                    <Minus size={13} />
                  </button>
                  <input
                    id="settings-max-auto-spawns"
                    ref={limitInputRef}
                    type="number"
                    inputMode="numeric"
                    min={MIN_AUTO_SPAWNS}
                    max={MAX_AUTO_SPAWNS}
                    step={1}
                    disabled={goalDisabled}
                    className="tf-input tf-mono tf-tabular tf-stepper-input"
                    aria-label="Agent 自动派生上限"
                    value={draftLimit}
                    onChange={(e) => setDraftLimit(e.target.value)}
                    onBlur={handleCommitDraft}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleCommitDraft();
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="tf-btn tf-btn-sm"
                    disabled={goalDisabled || currentNumeric >= MAX_AUTO_SPAWNS}
                    onClick={() => handleStep(1)}
                    aria-label="增加自动派生上限"
                  >
                    <Plus size={13} />
                  </button>
                  <span
                    className="tf-mono tf-tabular"
                    style={{ fontSize: 'var(--text-caption)', color: 'var(--color-muted)', marginLeft: 4 }}
                  >
                    0–{MAX_AUTO_SPAWNS}
                  </span>
                </div>

                <div style={{ fontSize: 'var(--text-caption)', color: 'var(--color-muted)' }}>
                  {goal.archived
                    ? '已归档目标不可修改，取消归档后可调整。'
                    : '防止 Agent 无限自派生节点的熔断上限，支持直接输入或滚轮调整；设为 0 则禁止自动派生。'}
                </div>
              </div>
            </section>
          )}
        </div>

        {/* Footer */}
        <div
          style={{
            padding: '10px 18px',
            borderTop: '1px solid var(--color-border)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
          }}
        >
          <span
            className="tf-mono tf-clamp-1"
            title={health?.dataDir}
            style={{ fontSize: 'var(--text-caption)', color: 'var(--color-muted)', minWidth: 0 }}
          >
            {health?.dataDir ?? ''}
          </span>
          <button type="button" className="tf-btn tf-btn-sm" onClick={handleClose}>
            完成
          </button>
        </div>
      </div>
    </div>
  );
}

import { useState } from 'react';
import {
  Archive,
  ArchiveRestore,
  Check,
  ChevronDown,
  ChevronRight,
  Download,
  FolderOpen,
  Moon,
  Pencil,
  Pin,
  PinOff,
  Plus,
  SlidersHorizontal,
  Sun,
  Trash2,
  X,
  type LucideIcon,
} from 'lucide-react';
import type { UpdateGoalInput } from '../../../shared/interfaces.ts';
import {
  REASONING_EFFORTS,
  type Goal,
  type HarnessKind,
  type Point,
  type ReasoningEffort,
  type Task,
} from '../../../shared/types.ts';
import {
  pickDirectory,
  type HealthResponse,
  type SseConnectionState,
} from '../lib/api.ts';

interface SidebarProps {
  open: boolean;
  onCloseMobile: () => void;
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  health: HealthResponse | null;
  healthError: string | null;
  onUpdateSettings: (body: {
    defaultEffort?: ReasoningEffort;
    defaultModels?: Partial<Record<HarnessKind, string | null>>;
  }) => Promise<void>;
  sseState: SseConnectionState;
  goals: Goal[];
  selectedGoalId: string | null;
  onSelectGoal: (goalId: string) => void;
  onCreateGoal: (data: {
    title: string;
    description?: string;
    cwd?: string;
  }) => Promise<void>;
  onUpdateGoal: (goalId: string, data: UpdateGoalInput) => Promise<void>;
  onDeleteGoal: (goalId: string) => Promise<void>;
  tasks: Task[];
  points: Point[];
  focusedTaskId: string | null;
  onFocusTask: (taskId: string | null) => void;
  onCreateTask: (data: { title: string; description?: string }) => Promise<void>;
  onOpenCreatePoint: (taskId?: string) => void;
  onOpenImportSession: () => void;
}

export function TrifoldLogo({ size = 20 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      style={{ flexShrink: 0 }}
    >
      <path
        d="M3 5.5L9 3v15.5L3 21V5.5Z"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinejoin="round"
      />
      <path
        d="M9 3l6 2.5V21l-6-2.5V3Z"
        fill="currentColor"
        fillOpacity="0.1"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinejoin="round"
      />
      <path
        d="M15 5.5L21 3v15.5L15 21V5.5Z"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function GoalAction({ icon: Icon, label, onClick, disabled }: {
  icon: LucideIcon;
  label: string;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button type="button" className="tf-icon-btn" style={{ width: 24, height: 24 }}
      aria-label={label} title={label} disabled={disabled} onClick={onClick}>
      <Icon size={13} />
    </button>
  );
}

export function Sidebar({
  open,
  onCloseMobile,
  theme,
  onToggleTheme,
  health,
  healthError,
  onUpdateSettings,
  sseState,
  goals,
  selectedGoalId,
  onSelectGoal,
  onCreateGoal,
  onUpdateGoal,
  onDeleteGoal,
  tasks,
  points,
  focusedTaskId,
  onFocusTask,
  onCreateTask,
  onOpenCreatePoint,
  onOpenImportSession,
}: SidebarProps) {
  const [showNewGoal, setShowNewGoal] = useState(false);
  const [goalTitle, setGoalTitle] = useState('');
  const [goalCwd, setGoalCwd] = useState('');
  const [goalDesc, setGoalDesc] = useState('');
  const [creatingGoal, setCreatingGoal] = useState(false);
  const [pickingDirTarget, setPickingDirTarget] = useState<'new' | 'edit' | null>(null);
  const [pickDirError, setPickDirError] = useState<string | null>(null);

  const [editingGoalId, setEditingGoalId] = useState<string | null>(null);
  const [editGoalTitle, setEditGoalTitle] = useState('');
  const [editGoalDesc, setEditGoalDesc] = useState('');
  const [editGoalCwd, setEditGoalCwd] = useState('');
  const [savingGoal, setSavingGoal] = useState(false);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const activeGoals = goals.filter((g) => !g.archived).sort((a, b) => Number(b.pinned) - Number(a.pinned));
  const archivedGoals = goals.filter((g) => g.archived);

  const [confirmDeleteGoalId, setConfirmDeleteGoalId] = useState<string | null>(
    null,
  );

  const [showNewTask, setShowNewTask] = useState(false);
  const [taskTitle, setTaskTitle] = useState('');
  const [taskDesc, setTaskDesc] = useState('');
  const [creatingTask, setCreatingTask] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);

  const sortedTasks = [...tasks].sort((a, b) => {
    if (a.position !== b.position) return a.position - b.position;
    return a.createdAt.localeCompare(b.createdAt);
  });

  const handlePickDirectory = async (target: 'new' | 'edit') => {
    if (pickingDirTarget) return;
    setPickingDirTarget(target);
    setPickDirError(null);
    const initialPath = (target === 'new' ? goalCwd : editGoalCwd).trim() || undefined;
    try {
      const result = await pickDirectory(initialPath);
      if (result.path) {
        if (target === 'new') setGoalCwd(result.path);
        else setEditGoalCwd(result.path);
      }
    } catch (err) {
      setPickDirError(err instanceof Error ? err.message : '打开目录选择器失败，请手动输入路径');
    } finally {
      setPickingDirTarget(null);
    }
  };

  const handleSubmitGoal = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = goalTitle.trim();
    if (!trimmed || creatingGoal) return;
    setCreatingGoal(true);
    try {
      await onCreateGoal({
        title: trimmed,
        cwd: goalCwd.trim() || undefined,
        description: goalDesc.trim() || undefined,
      });
      setGoalTitle('');
      setGoalCwd('');
      setGoalDesc('');
      setShowNewGoal(false);
    } finally {
      setCreatingGoal(false);
    }
  };

  const selectGoal = (id: string) => {
    onSelectGoal(id);
    setConfirmDeleteGoalId(null);
    onCloseMobile();
  };

  const changeGoalFlags = async (id: string, flags: Pick<UpdateGoalInput, 'pinned' | 'archived'>) => {
    setSavingGoal(true);
    try {
      await onUpdateGoal(id, flags);
    } catch {
      // App reports the error and keeps the last confirmed flags.
    } finally {
      setSavingGoal(false);
    }
  };

  const beginEditGoal = (g: Goal) => {
    setEditingGoalId(g.id);
    setEditGoalTitle(g.title);
    setEditGoalDesc(g.description ?? '');
    setEditGoalCwd(g.cwd ?? '');
  };

  const handleSaveEditGoal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingGoalId || !editGoalTitle.trim() || savingGoal) return;
    setSavingGoal(true);
    try {
      await onUpdateGoal(editingGoalId, {
        title: editGoalTitle.trim(),
        description: editGoalDesc.trim(),
        cwd: editGoalCwd.trim(),
      });
      setEditingGoalId(null);
    } finally {
      setSavingGoal(false);
    }
  };

  const handleSubmitTask = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = taskTitle.trim();
    if (!trimmed || creatingTask) return;
    setCreatingTask(true);
    try {
      await onCreateTask({
        title: trimmed,
        description: taskDesc.trim() || undefined,
      });
      setTaskTitle('');
      setTaskDesc('');
      setShowNewTask(false);
    } finally {
      setCreatingTask(false);
    }
  };

  const codexHealth = health?.harnesses.find((h) => h.kind === 'codex');
  const agyHealth = health?.harnesses.find((h) => h.kind === 'agy');
  const defaultEffort: ReasoningEffort = health?.settings?.defaultEffort ?? 'high';
  const defaultModels = health?.settings?.defaultModels ?? {};

  const handleSaveSettings = async (body: {
    defaultEffort?: ReasoningEffort;
    defaultModels?: Partial<Record<HarnessKind, string | null>>;
  }) => {
    if (savingSettings) return;
    setSavingSettings(true);
    try {
      await onUpdateSettings(body);
    } finally {
      setSavingSettings(false);
    }
  };

  return (
    <>
      {open && (
        <div
          className="tf-sidebar-scrim"
          onClick={onCloseMobile}
          aria-hidden="true"
        />
      )}
      <aside className="tf-sidebar" data-open={open ? 'true' : 'false'}>
        {/* Brand Header */}
        <div
          style={{
            height: 52,
            padding: '0 14px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            borderBottom: '1px solid var(--color-border)',
            flexShrink: 0,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
            <TrifoldLogo size={20} />
            <span
              style={{
                fontWeight: 600,
                fontSize: '0.9375rem',
                letterSpacing: '-0.02em',
              }}
            >
              Trifold
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            <button
              type="button"
              className="tf-icon-btn"
              onClick={onToggleTheme}
              aria-label={theme === 'dark' ? '切换浅色外观' : '切换深色外观'}
              title={theme === 'dark' ? '切换浅色外观' : '切换深色外观'}
            >
              {theme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
            </button>
            <button
              type="button"
              className="tf-icon-btn tf-mobile-only"
              onClick={onCloseMobile}
              aria-label="关闭侧边栏"
            >
              <X size={16} />
            </button>
          </div>
        </div>

        {/* Live Runtime Health Strip */}
        <div
          style={{
            padding: '10px 14px',
            borderBottom: '1px solid var(--color-border)',
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
            flexShrink: 0,
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
            }}
          >
            <HarnessHealthPill label="Codex" status={codexHealth} />
            <HarnessHealthPill label="AGY" status={agyHealth} />
          </div>
          <button
            type="button"
            onClick={() => setShowSettings((v) => !v)}
            aria-expanded={showSettings}
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              width: '100%',
              padding: '4px 8px',
              borderRadius: 'var(--radius-tight)',
              border: '1px solid var(--color-border)',
              background: showSettings
                ? 'var(--color-surface-soft)'
                : 'var(--color-canvas)',
              color: 'var(--color-body)',
              fontSize: 'var(--text-caption)',
              cursor: 'pointer',
            }}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <SlidersHorizontal size={12} style={{ color: 'var(--color-muted)' }} />
              <span>默认思考强度</span>
            </span>
            <span
              className="tf-mono"
              style={{ fontWeight: 600, color: 'var(--color-ink)' }}
            >
              {defaultEffort}
            </span>
          </button>
          {showSettings && (
            <div
              style={{
                padding: '8px',
                borderRadius: 'var(--radius-tight)',
                border: '1px solid var(--color-border)',
                background: 'var(--color-canvas)',
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
              }}
            >
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(4, 1fr)',
                  gap: 4,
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
                      disabled={savingSettings}
                      onClick={() => void handleSaveSettings({ defaultEffort: level })}
                      className="tf-mono"
                      style={{
                        height: 24,
                        borderRadius: 4,
                        border: active
                          ? '1px solid var(--color-ink)'
                          : '1px solid var(--color-border)',
                        background: active
                          ? 'var(--color-ink)'
                          : 'transparent',
                        color: active
                          ? 'var(--color-surface)'
                          : 'var(--color-body)',
                        fontSize: 'var(--text-caption)',
                        fontWeight: active ? 600 : 400,
                        cursor: 'pointer',
                      }}
                    >
                      {level}
                    </button>
                  );
                })}
              </div>
              {([
                ['codex', 'Codex 默认模型', codexHealth],
                ['agy', 'AGY 默认模型', agyHealth],
              ] as const).map(([kind, label, info]) => {
                const models = info?.models ?? [];
                const current = defaultModels[kind] ?? '';
                if (!models.length && !current) return null;
                return (
                  <label
                    key={kind}
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 3,
                      fontSize: 'var(--text-caption)',
                      color: 'var(--color-muted)',
                    }}
                  >
                    <span>{label}</span>
                    <select
                      className="tf-select tf-mono"
                      style={{ height: 26, fontSize: 'var(--text-caption)' }}
                      disabled={savingSettings}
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
          {healthError && (
            <div
              style={{
                fontSize: 'var(--text-caption)',
                color: 'var(--color-danger)',
              }}
            >
              后端检测失败：{healthError}
            </div>
          )}
          {sseState.reconnecting && (
            <div
              style={{
                fontSize: 'var(--text-caption)',
                color: 'var(--color-stale)',
                display: 'flex',
                alignItems: 'center',
                gap: 6,
              }}
            >
              <span className="tf-dot tf-dot-stale" />
              <span>实时事件流重连中…</span>
            </div>
          )}
        </div>

        {/* Scrollable Goals + Tasks */}
        <div
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: 'auto',
            padding: '14px 10px',
            display: 'flex',
            flexDirection: 'column',
            gap: 20,
          }}
        >
          {/* Goals Section */}
          <section aria-label="目标列表">
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                padding: '0 6px',
                marginBottom: 6,
              }}
            >
              <span
                className="tf-mono"
                style={{
                  fontSize: 'var(--text-caption)',
                  fontWeight: 500,
                  color: 'var(--color-muted)',
                  letterSpacing: '0.04em',
                }}
              >
                目标 · GOALS
              </span>
              <button
                type="button"
                className="tf-icon-btn"
                style={{ width: 24, height: 24 }}
                onClick={() => setShowNewGoal((v) => !v)}
                aria-label="新建目标"
                title="新建目标"
              >
                {showNewGoal ? <X size={14} /> : <Plus size={14} />}
              </button>
            </div>

            {showNewGoal && (
              <form
                onSubmit={handleSubmitGoal}
                style={{
                  padding: 10,
                  marginBottom: 8,
                  borderRadius: 'var(--radius-tight)',
                  border: '1px solid var(--color-border)',
                  background: 'var(--color-canvas)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                }}
              >
                <input
                  className="tf-input"
                  placeholder="目标标题（必填）"
                  value={goalTitle}
                  onChange={(e) => setGoalTitle(e.target.value)}
                  autoFocus
                  required
                />
                <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                  <input
                    className="tf-input tf-mono"
                    style={{ fontSize: 'var(--text-caption)', flex: 1, minWidth: 0 }}
                    placeholder="工作目录 cwd（可选）"
                    value={goalCwd}
                    onChange={(e) => setGoalCwd(e.target.value)}
                  />
                  <button
                    type="button"
                    className="tf-icon-btn"
                    style={{ width: 32, height: 32, flexShrink: 0 }}
                    onClick={() => void handlePickDirectory('new')}
                    disabled={pickingDirTarget !== null}
                    aria-label="在文件管理器中选择工作目录"
                    title="在文件管理器中选择目录"
                  >
                    <FolderOpen size={14} />
                  </button>
                </div>
                {pickDirError && (
                  <div style={{ fontSize: 'var(--text-caption)', color: 'var(--color-failed)' }}>
                    {pickDirError}
                  </div>
                )}
                <textarea
                  className="tf-textarea"
                  rows={2}
                  style={{ fontSize: 'var(--text-caption)' }}
                  placeholder="目标背景（可选）"
                  value={goalDesc}
                  onChange={(e) => setGoalDesc(e.target.value)}
                />
                <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
                  <button
                    type="button"
                    className="tf-btn tf-btn-sm tf-btn-ghost"
                    onClick={() => setShowNewGoal(false)}
                  >
                    取消
                  </button>
                  <button
                    type="submit"
                    className="tf-btn tf-btn-sm tf-btn-primary"
                    disabled={!goalTitle.trim() || creatingGoal}
                  >
                    {creatingGoal ? '创建中…' : '创建'}
                  </button>
                </div>
              </form>
            )}

            <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
              {goals.length === 0 ? (
                <div
                  style={{
                    padding: '10px 8px',
                    fontSize: 'var(--text-caption)',
                    color: 'var(--color-muted)',
                  }}
                >
                  暂无目标
                </div>
              ) : (
                activeGoals.map((g) => {
                  const selected = g.id === selectedGoalId;
                  const isEditing = editingGoalId === g.id;
                  const isConfirmingDel = confirmDeleteGoalId === g.id;

                  if (isEditing) {
                    return (
                      <form
                        key={g.id}
                        onSubmit={handleSaveEditGoal}
                        style={{
                          padding: 10,
                          margin: '4px 0',
                          borderRadius: 'var(--radius-tight)',
                          border: '1px solid var(--color-border-strong)',
                          background: 'var(--color-canvas)',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 8,
                        }}
                      >
                        <input
                          className="tf-input"
                          value={editGoalTitle}
                          onChange={(e) => setEditGoalTitle(e.target.value)}
                          placeholder="目标标题"
                          required
                        />
                        <textarea
                          className="tf-textarea"
                          rows={2}
                          style={{ fontSize: 'var(--text-caption)' }}
                          value={editGoalDesc}
                          onChange={(e) => setEditGoalDesc(e.target.value)}
                          placeholder="目标描述（可选）"
                        />
                        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                          <input
                            className="tf-input tf-mono"
                            style={{ fontSize: 'var(--text-caption)', flex: 1, minWidth: 0 }}
                            value={editGoalCwd}
                            onChange={(e) => setEditGoalCwd(e.target.value)}
                            placeholder="工作目录 cwd"
                          />
                          <button
                            type="button"
                            className="tf-icon-btn"
                            style={{ width: 32, height: 32, flexShrink: 0 }}
                            onClick={() => void handlePickDirectory('edit')}
                            disabled={pickingDirTarget !== null}
                            aria-label="在文件管理器中选择工作目录"
                            title="在文件管理器中选择目录"
                          >
                            <FolderOpen size={14} />
                          </button>
                        </div>
                        {pickDirError && (
                          <div style={{ fontSize: 'var(--text-caption)', color: 'var(--color-failed)' }}>
                            {pickDirError}
                          </div>
                        )}
                        <div
                          style={{
                            display: 'flex',
                            gap: 6,
                            justifyContent: 'flex-end',
                          }}
                        >
                          <button
                            type="button"
                            className="tf-btn tf-btn-sm tf-btn-ghost"
                            onClick={() => setEditingGoalId(null)}
                          >
                            取消
                          </button>
                          <button
                            type="submit"
                            className="tf-btn tf-btn-sm tf-btn-primary"
                            disabled={savingGoal}
                          >
                            {savingGoal ? '保存…' : '保存'}
                          </button>
                        </div>
                      </form>
                    );
                  }

                  return (
                    <div
                      key={g.id}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 4,
                        padding: '6px 8px',
                        borderRadius: 'var(--radius-tight)',
                        background: selected
                          ? 'var(--color-surface-soft)'
                          : 'transparent',
                        border: selected
                          ? '1px solid var(--color-border)'
                          : '1px solid transparent',
                      }}
                    >
                      <button
                        type="button"
                        onClick={() => selectGoal(g.id)}
                        title={g.title}
                        aria-current={selected}
                        style={{
                          flex: 1,
                          minWidth: 0,
                          textAlign: 'left',
                          border: 'none',
                          background: 'transparent',
                          padding: 0,
                          cursor: 'pointer',
                          display: 'flex',
                          alignItems: 'center',
                          gap: 5,
                        }}
                      >
                        {g.pinned && <Pin size={12} aria-label="已置顶" style={{ flexShrink: 0, color: 'var(--color-muted)' }} />}
                        <span
                          className="tf-clamp-1"
                          style={{
                            fontWeight: selected ? 600 : 400,
                            color: selected
                              ? 'var(--color-ink)'
                              : 'var(--color-body)',
                          }}
                        >
                          {g.title}
                        </span>
                      </button>

                      {selected && !isConfirmingDel && (
                        <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
                          <GoalAction icon={g.pinned ? PinOff : Pin} label={g.pinned ? '取消置顶' : '置顶'}
                            disabled={savingGoal} onClick={() => void changeGoalFlags(g.id, { pinned: !g.pinned })} />
                          <GoalAction icon={Archive} label="归档" disabled={savingGoal}
                            onClick={() => void changeGoalFlags(g.id, { archived: true })} />
                          <GoalAction icon={Pencil} label="编辑目标" onClick={() => beginEditGoal(g)} />
                          <GoalAction icon={Trash2} label="删除目标" onClick={() => setConfirmDeleteGoalId(g.id)} />
                        </div>
                      )}

                      {isConfirmingDel && (
                        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                          <button
                            type="button"
                            className="tf-btn tf-btn-sm tf-btn-danger"
                            style={{ height: 24, padding: '0 6px' }}
                            onClick={async () => {
                              await onDeleteGoal(g.id);
                              setConfirmDeleteGoalId(null);
                            }}
                          >
                            <Check size={12} />
                            删除
                          </button>
                          <button
                            type="button"
                            className="tf-icon-btn"
                            style={{ width: 24, height: 24 }}
                            onClick={() => setConfirmDeleteGoalId(null)}
                            aria-label="取消删除"
                          >
                            <X size={13} />
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })
              )}
              {archivedGoals.length > 0 && (
                <>
                  <button
                    type="button"
                    className="tf-btn tf-btn-sm tf-btn-ghost"
                    style={{ justifyContent: 'flex-start', padding: '0 6px', marginTop: 4, color: 'var(--color-muted)' }}
                    aria-expanded={archiveOpen}
                    onClick={() => setArchiveOpen((open) => !open)}
                  >
                    {archiveOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    已归档 ({archivedGoals.length})
                  </button>
                  {archiveOpen && archivedGoals.map((g) => (
                    <div key={g.id} style={{
                      display: 'flex', alignItems: 'center', padding: '3px 8px 3px 24px',
                      borderRadius: 'var(--radius-tight)',
                      background: g.id === selectedGoalId ? 'var(--color-surface-soft)' : 'transparent',
                    }}>
                      <button
                        type="button"
                        title={g.title}
                        aria-current={g.id === selectedGoalId}
                        className="tf-btn tf-btn-sm tf-btn-ghost"
                        style={{ flex: 1, minWidth: 0, justifyContent: 'flex-start', padding: 0, color: 'var(--color-muted)' }}
                        onClick={() => selectGoal(g.id)}
                      >
                        <span className="tf-clamp-1">{g.title}</span>
                      </button>
                      <GoalAction icon={ArchiveRestore} label="取消归档" disabled={savingGoal}
                        onClick={() => void changeGoalFlags(g.id, { archived: false })} />
                    </div>
                  ))}
                </>
              )}
            </div>
          </section>

          {/* Tasks Under Selected Goal */}
          {selectedGoalId && (
            <section aria-label="任务列表">
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  padding: '0 6px',
                  marginBottom: 6,
                }}
              >
                <span
                  className="tf-mono"
                  style={{
                    fontSize: 'var(--text-caption)',
                    fontWeight: 500,
                    color: 'var(--color-muted)',
                    letterSpacing: '0.04em',
                  }}
                >
                  任务 · TASKS
                </span>
                <button
                  type="button"
                  className="tf-icon-btn"
                  style={{ width: 24, height: 24 }}
                  onClick={() => setShowNewTask((v) => !v)}
                  aria-label="新建任务"
                  title="新建任务"
                >
                  {showNewTask ? <X size={14} /> : <Plus size={14} />}
                </button>
              </div>

              {showNewTask && (
                <form
                  onSubmit={handleSubmitTask}
                  style={{
                    padding: 10,
                    marginBottom: 8,
                    borderRadius: 'var(--radius-tight)',
                    border: '1px solid var(--color-border)',
                    background: 'var(--color-canvas)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                  }}
                >
                  <input
                    className="tf-input"
                    placeholder="任务名称（如：数据架构探索）"
                    value={taskTitle}
                    onChange={(e) => setTaskTitle(e.target.value)}
                    autoFocus
                    required
                  />
                  <input
                    className="tf-input"
                    style={{ fontSize: 'var(--text-caption)' }}
                    placeholder="简短描述（可选）"
                    value={taskDesc}
                    onChange={(e) => setTaskDesc(e.target.value)}
                  />
                  <div
                    style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}
                  >
                    <button
                      type="button"
                      className="tf-btn tf-btn-sm tf-btn-ghost"
                      onClick={() => setShowNewTask(false)}
                    >
                      取消
                    </button>
                    <button
                      type="submit"
                      className="tf-btn tf-btn-sm tf-btn-primary"
                      disabled={!taskTitle.trim() || creatingTask}
                    >
                      {creatingTask ? '添加…' : '添加'}
                    </button>
                  </div>
                </form>
              )}

              <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                {sortedTasks.length === 0 ? (
                  <div
                    style={{
                      padding: '8px 6px',
                      fontSize: 'var(--text-caption)',
                      color: 'var(--color-muted)',
                    }}
                  >
                    暂无任务，点右上角 + 创建
                  </div>
                ) : (
                  sortedTasks.map((t) => {
                    const taskPoints = points.filter((p) => p.taskId === t.id);
                    const doneCount = taskPoints.filter(
                      (p) => p.status === 'done',
                    ).length;
                    const focused = focusedTaskId === t.id;
                    return (
                      <div
                        key={t.id}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 4,
                          padding: '5px 8px',
                          borderRadius: 'var(--radius-tight)',
                          background: focused
                            ? 'var(--color-surface-soft)'
                            : 'transparent',
                          border: focused
                            ? '1px solid var(--color-border)'
                            : '1px solid transparent',
                        }}
                      >
                        <button
                          type="button"
                          onClick={() => onFocusTask(focused ? null : t.id)}
                          style={{
                            flex: 1,
                            minWidth: 0,
                            border: 'none',
                            background: 'transparent',
                            padding: 0,
                            textAlign: 'left',
                            cursor: 'pointer',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 8,
                          }}
                        >
                          <span
                            className="tf-clamp-1"
                            style={{
                              color: focused
                                ? 'var(--color-ink)'
                                : 'var(--color-body)',
                              fontWeight: focused ? 500 : 400,
                            }}
                          >
                            {t.title}
                          </span>
                          <span
                            className="tf-mono tf-tabular"
                            style={{
                              fontSize: 'var(--text-caption)',
                              color: 'var(--color-muted)',
                              flexShrink: 0,
                            }}
                          >
                            {doneCount}/{taskPoints.length}
                          </span>
                        </button>
                        <button
                          type="button"
                          className="tf-icon-btn"
                          style={{ width: 22, height: 22 }}
                          onClick={() => onOpenCreatePoint(t.id)}
                          aria-label={`在 ${t.title} 下新建探索点`}
                          title="在此任务下新建探索点"
                        >
                          <Plus size={13} />
                        </button>
                      </div>
                    );
                  })
                )}
              </div>
            </section>
          )}
        </div>

        {/* Bottom Action Footer */}
        <div
          style={{
            padding: '12px 14px',
            borderTop: '1px solid var(--color-border)',
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            flexShrink: 0,
          }}
        >
          <button
            type="button"
            className="tf-btn"
            style={{ width: '100%', justifyContent: 'center' }}
            disabled={!selectedGoalId}
            onClick={() => {
              onOpenImportSession();
              onCloseMobile();
            }}
          >
            <Download size={14} />
            <span>导入原生 Session</span>
          </button>
          {health?.dataDir && (
            <div
              className="tf-mono tf-clamp-1"
              title={health.dataDir}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                fontSize: 'var(--text-caption)',
                color: 'var(--color-muted)',
              }}
            >
              <FolderOpen size={12} style={{ flexShrink: 0 }} />
              <span className="tf-clamp-1">{health.dataDir}</span>
            </div>
          )}
        </div>
      </aside>
    </>
  );
}

function HarnessHealthPill({
  label,
  status,
}: {
  label: string;
  status: HealthResponse['harnesses'][number] | undefined;
}) {
  const titleText = !status
    ? `${label}：状态未知`
    : status.available
      ? `${label} 可用${status.version ? ` (${status.version})` : ''}${status.defaultModel ? ` · 默认 ${status.defaultModel}` : ''}`
      : `${label} 不可用${status.detail ? `：${status.detail}` : ''}`;

  return (
    <div
      title={titleText}
      style={{
        flex: 1,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 6,
        padding: '4px 8px',
        borderRadius: 'var(--radius-tight)',
        border: '1px solid var(--color-border)',
        background: 'var(--color-canvas)',
        fontSize: 'var(--text-caption)',
      }}
    >
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
        <span
          className="tf-dot"
          style={
            !status
              ? {
                  background: 'transparent',
                  border: '1.5px solid var(--color-faint)',
                }
              : status.available
                ? { background: 'var(--color-done)' }
                : {
                    background: 'transparent',
                    border: '1.5px solid var(--color-danger)',
                  }
          }
        />
        <span className="tf-mono" style={{ fontWeight: 500 }}>
          {label}
        </span>
      </span>
      <span style={{ color: 'var(--color-muted)' }}>
        {!status ? '—' : status.available ? '就绪' : '离线'}
      </span>
    </div>
  );
}

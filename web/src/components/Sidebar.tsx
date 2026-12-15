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
  Settings,
  Sun,
  Terminal,
  Trash2,
  X,
  type LucideIcon,
} from 'lucide-react';
import type { UpdateGoalInput } from '../../../shared/interfaces.ts';
import type {
  Goal,
  GoalRemoteConfig,
  Point,
  SshHostEntry,
  SshTestResult,
  Task,
} from '../../../shared/types.ts';
import {
  fetchSshHosts,
  getErrorMessage,
  pickDirectory,
  testSshConnection,
  type HealthResponse,
  type SseConnectionState,
} from '../lib/api.ts';
import { getHarnessShortName } from '../lib/layout.ts';

interface SidebarProps {
  open: boolean;
  onCloseMobile: () => void;
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  health: HealthResponse | null;
  healthError: string | null;
  sseState: SseConnectionState;
  goals: Goal[];
  selectedGoalId: string | null;
  onSelectGoal: (goalId: string) => void;
  onCreateGoal: (data: {
    title: string;
    description?: string;
    cwd?: string;
    remote?: GoalRemoteConfig | null;
  }) => Promise<void>;
  onUpdateGoal: (goalId: string, data: UpdateGoalInput) => Promise<void>;
  onDeleteGoal: (goalId: string) => Promise<void>;
  tasks: Task[];
  points: Point[];
  focusedTaskId: string | null;
  onFocusTask: (taskId: string | null) => void;
  onCreateTask: (data: { title: string; description?: string }) => Promise<void>;
  onUpdateTask: (taskId: string, data: { title?: string; description?: string }) => Promise<void>;
  onDeleteTask: (taskId: string) => Promise<void>;
  onOpenCreatePoint: (taskId?: string) => void;
  onOpenImportSession: () => void;
  onOpenSettings: () => void;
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
  onUpdateTask,
  onDeleteTask,
  onOpenCreatePoint,
  onOpenImportSession,
  onOpenSettings,
}: SidebarProps) {
  const [showNewGoal, setShowNewGoal] = useState(false);
  const [goalTitle, setGoalTitle] = useState('');
  const [goalCwd, setGoalCwd] = useState('');
  const [goalDesc, setGoalDesc] = useState('');
  const [goalWorkspaceMode, setGoalWorkspaceMode] = useState<'local' | 'ssh'>('local');
  const [goalSshTarget, setGoalSshTarget] = useState('');
  const [goalCustomSsh, setGoalCustomSsh] = useState(false);
  const [goalRemoteCwd, setGoalRemoteCwd] = useState('');
  const [creatingGoal, setCreatingGoal] = useState(false);
  const [pickingDirTarget, setPickingDirTarget] = useState<'new' | 'edit' | null>(null);
  const [pickDirError, setPickDirError] = useState<string | null>(null);
  const [sshHosts, setSshHosts] = useState<SshHostEntry[]>([]);
  const [testingSshTarget, setTestingSshTarget] = useState<'new' | 'edit' | null>(null);
  const [sshTestResult, setSshTestResult] = useState<{ target: 'new' | 'edit'; result: SshTestResult } | null>(null);

  const [editingGoalId, setEditingGoalId] = useState<string | null>(null);
  const [editGoalTitle, setEditGoalTitle] = useState('');
  const [editGoalDesc, setEditGoalDesc] = useState('');
  const [editGoalCwd, setEditGoalCwd] = useState('');
  const [editGoalWorkspaceMode, setEditGoalWorkspaceMode] = useState<'local' | 'ssh'>('local');
  const [editGoalSshTarget, setEditGoalSshTarget] = useState('');
  const [editGoalCustomSsh, setEditGoalCustomSsh] = useState(false);
  const [editGoalRemoteCwd, setEditGoalRemoteCwd] = useState('');
  const [savingGoal, setSavingGoal] = useState(false);

  const loadSshHosts = async () => {
    try {
      const { hosts } = await fetchSshHosts();
      setSshHosts(hosts);
      return hosts;
    } catch {
      return sshHosts;
    }
  };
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
  const [editingTaskId, setEditingTaskId] = useState<string | null>(null);
  const [editTaskTitle, setEditTaskTitle] = useState('');
  const [editTaskDesc, setEditTaskDesc] = useState('');
  const [savingTask, setSavingTask] = useState(false);
  const [confirmDeleteTaskId, setConfirmDeleteTaskId] = useState<string | null>(null);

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

  const handleTestSsh = async (target: 'new' | 'edit') => {
    if (testingSshTarget) return;
    const sshTarget = (target === 'new' ? goalSshTarget : editGoalSshTarget).trim();
    const remoteCwd = (target === 'new' ? goalRemoteCwd : editGoalRemoteCwd).trim();
    if (!sshTarget || !remoteCwd) return;
    setTestingSshTarget(target);
    setSshTestResult(null);
    try {
      const result = await testSshConnection({ sshTarget, remoteCwd });
      setSshTestResult({ target, result });
    } catch (err) {
      setSshTestResult({
        target,
        result: {
          ok: false,
          sshTarget,
          remoteCwd,
          error: getErrorMessage(err),
          latencyMs: 0,
        },
      });
    } finally {
      setTestingSshTarget(null);
    }
  };

  const handleSubmitGoal = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = goalTitle.trim();
    const isSsh = goalWorkspaceMode === 'ssh';
    const sshTarget = goalSshTarget.trim();
    const remoteCwd = goalRemoteCwd.trim();
    const localCwd = goalCwd.trim();
    if (!trimmed || creatingGoal) return;
    if (isSsh ? (!sshTarget || !remoteCwd) : !localCwd) return;
    setCreatingGoal(true);
    try {
      await onCreateGoal({
        title: trimmed,
        cwd: isSsh ? undefined : localCwd,
        remote: isSsh ? { sshTarget, remoteCwd } : null,
        description: goalDesc.trim() || undefined,
      });
      setGoalTitle('');
      setGoalCwd('');
      setGoalDesc('');
      setGoalWorkspaceMode('local');
      setGoalSshTarget('');
      setGoalCustomSsh(false);
      setGoalRemoteCwd('');
      setSshTestResult(null);
      setShowNewGoal(false);
    } finally {
      setCreatingGoal(false);
    }
  };

  const selectGoal = (id: string) => {
    onSelectGoal(id);
    setConfirmDeleteGoalId(null);
    setEditingTaskId(null);
    setConfirmDeleteTaskId(null);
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
    setEditGoalWorkspaceMode(g.remote ? 'ssh' : 'local');
    setEditGoalSshTarget(g.remote?.sshTarget ?? '');
    setEditGoalCustomSsh(false);
    setEditGoalRemoteCwd(g.remote?.remoteCwd ?? '');
    setSshTestResult(null);
    if (g.remote) {
      void loadSshHosts().then((hosts) => {
        if (g.remote && hosts.length > 0 && !hosts.some((h) => h.alias === g.remote!.sshTarget)) {
          setEditGoalCustomSsh(true);
        }
      });
    }
  };

  const handleSaveEditGoal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingGoalId || !editGoalTitle.trim() || savingGoal) return;
    const isSsh = editGoalWorkspaceMode === 'ssh';
    const sshTarget = editGoalSshTarget.trim();
    const remoteCwd = editGoalRemoteCwd.trim();
    const localCwd = editGoalCwd.trim();
    if (isSsh ? (!sshTarget || !remoteCwd) : !localCwd) return;
    setSavingGoal(true);
    try {
      await onUpdateGoal(editingGoalId, {
        title: editGoalTitle.trim(),
        description: editGoalDesc.trim(),
        ...(isSsh ? {} : { cwd: localCwd }),
        remote: isSsh ? { sshTarget, remoteCwd } : null,
      });
      setEditingGoalId(null);
      setSshTestResult(null);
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

  const beginEditTask = (t: Task) => {
    setConfirmDeleteTaskId(null);
    setEditingTaskId(t.id);
    setEditTaskTitle(t.title);
    setEditTaskDesc(t.description ?? '');
  };

  const handleSaveEditTask = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingTaskId || !editTaskTitle.trim() || savingTask) return;
    setSavingTask(true);
    try {
      await onUpdateTask(editingTaskId, {
        title: editTaskTitle.trim(),
        description: editTaskDesc.trim(),
      });
      setEditingTaskId(null);
    } finally {
      setSavingTask(false);
    }
  };

  const harnesses = health?.harnesses ?? [];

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

        {/* Compact Scalable Runtime Summary Strip */}
        <div className="tf-harness-strip">
          <HarnessSummaryBar
            harnesses={harnesses}
            loaded={Boolean(health)}
            hasError={Boolean(healthError)}
            onOpenSettings={onOpenSettings}
          />
          {healthError && (
            <div
              style={{
                padding: '0 6px',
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
                padding: '0 6px',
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
                <div
                  className="tf-segmented"
                  role="tablist"
                  aria-label="工作区类型"
                  style={{ display: 'grid', gridTemplateColumns: '1fr 1fr' }}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={goalWorkspaceMode === 'local'}
                    className="tf-segmented-item"
                    data-active={goalWorkspaceMode === 'local' ? 'true' : 'false'}
                    style={{ height: 24, fontSize: 'var(--text-caption)', justifyContent: 'center' }}
                    onClick={() => {
                      setGoalWorkspaceMode('local');
                      setSshTestResult(null);
                    }}
                  >
                    本地目录
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={goalWorkspaceMode === 'ssh'}
                    className="tf-segmented-item"
                    data-active={goalWorkspaceMode === 'ssh' ? 'true' : 'false'}
                    style={{ height: 24, fontSize: 'var(--text-caption)', justifyContent: 'center' }}
                    onClick={() => {
                      setGoalWorkspaceMode('ssh');
                      setPickDirError(null);
                      void loadSshHosts();
                    }}
                  >
                    远端 SSH
                  </button>
                </div>
                {goalWorkspaceMode === 'local' ? (
                  <>
                    <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                      <input
                        className="tf-input tf-mono"
                        style={{ fontSize: 'var(--text-caption)', flex: 1, minWidth: 0 }}
                        placeholder="工作目录（必填）"
                        title="Agent 会在这个目录里读写文件"
                        required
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
                      <div style={{ fontSize: 'var(--text-caption)', color: 'var(--color-danger)' }}>
                        {pickDirError}
                      </div>
                    )}
                  </>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {sshHosts.length > 0 && !goalCustomSsh ? (
                      <select
                        className="tf-select tf-mono"
                        style={{ fontSize: 'var(--text-caption)' }}
                        aria-label="SSH 目标"
                        value={goalSshTarget}
                        onChange={(e) => {
                          setSshTestResult(null);
                          if (e.target.value === '__custom__') {
                            setGoalCustomSsh(true);
                            setGoalSshTarget('');
                          } else {
                            setGoalSshTarget(e.target.value);
                          }
                        }}
                        required
                      >
                        <option value="">从 ~/.ssh/config 选择…</option>
                        {sshHosts.map((h) => (
                          <option key={h.alias} value={h.alias}>
                            {h.alias}
                            {h.hostName && h.hostName !== h.alias
                              ? ` (${h.user ? `${h.user}@` : ''}${h.hostName})`
                              : ''}
                          </option>
                        ))}
                        <option value="__custom__">+ 手动输入…</option>
                      </select>
                    ) : (
                      <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
                        <input
                          className="tf-input tf-mono"
                          style={{ fontSize: 'var(--text-caption)', flex: 1, minWidth: 0 }}
                          placeholder="SSH 目标 (alias 或 user@host)"
                          aria-label="SSH 目标"
                          value={goalSshTarget}
                          onChange={(e) => {
                            setGoalSshTarget(e.target.value);
                            setSshTestResult(null);
                          }}
                          required
                        />
                        {sshHosts.length > 0 && (
                          <button
                            type="button"
                            className="tf-btn tf-btn-sm tf-btn-ghost"
                            style={{ padding: '0 6px', flexShrink: 0 }}
                            onClick={() => {
                              setGoalCustomSsh(false);
                              setGoalSshTarget('');
                              setSshTestResult(null);
                            }}
                          >
                            列表
                          </button>
                        )}
                      </div>
                    )}
                    <input
                      className="tf-input tf-mono"
                      style={{ fontSize: 'var(--text-caption)' }}
                      placeholder="远端目录 (/path/to/repo)"
                      aria-label="远端目录"
                      value={goalRemoteCwd}
                      onChange={(e) => {
                        setGoalRemoteCwd(e.target.value);
                        setSshTestResult(null);
                      }}
                      required
                    />
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                      <button
                        type="button"
                        className="tf-btn tf-btn-sm"
                        disabled={!goalSshTarget.trim() || !goalRemoteCwd.trim() || testingSshTarget !== null}
                        onClick={() => void handleTestSsh('new')}
                      >
                        {testingSshTarget === 'new' ? '测试中…' : '测试连接'}
                      </button>
                      {sshTestResult?.target === 'new' && sshTestResult.result.ok && (
                        <span
                          className="tf-mono tf-clamp-1"
                          title={sshTestResult.result.resolvedRemoteCwd}
                          style={{ fontSize: 'var(--text-caption)', color: 'var(--color-ink)', minWidth: 0 }}
                        >
                          已连通 ({sshTestResult.result.latencyMs}ms)
                        </span>
                      )}
                    </div>
                    {sshTestResult?.target === 'new' && !sshTestResult.result.ok && (
                      <div style={{ fontSize: 'var(--text-caption)', color: 'var(--color-danger)', wordBreak: 'break-word' }}>
                        {sshTestResult.result.error}
                      </div>
                    )}
                    {health?.settings?.permissionMode !== 'full-access' && (
                      <div style={{ fontSize: 'var(--text-caption)', color: 'var(--color-muted)' }}>
                        建议在左下角「设置」开启完全权限，便于本机 CLI 访问 SSH 密钥。
                      </div>
                    )}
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
                    disabled={
                      !goalTitle.trim() ||
                      (goalWorkspaceMode === 'ssh'
                        ? !goalSshTarget.trim() || !goalRemoteCwd.trim()
                        : !goalCwd.trim()) ||
                      creatingGoal
                    }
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
                        <div
                          className="tf-segmented"
                          role="tablist"
                          aria-label="工作区类型"
                          style={{ display: 'grid', gridTemplateColumns: '1fr 1fr' }}
                        >
                          <button
                            type="button"
                            role="tab"
                            aria-selected={editGoalWorkspaceMode === 'local'}
                            className="tf-segmented-item"
                            data-active={editGoalWorkspaceMode === 'local' ? 'true' : 'false'}
                            style={{ height: 24, fontSize: 'var(--text-caption)', justifyContent: 'center' }}
                            onClick={() => {
                              setEditGoalWorkspaceMode('local');
                              setSshTestResult(null);
                            }}
                          >
                            本地目录
                          </button>
                          <button
                            type="button"
                            role="tab"
                            aria-selected={editGoalWorkspaceMode === 'ssh'}
                            className="tf-segmented-item"
                            data-active={editGoalWorkspaceMode === 'ssh' ? 'true' : 'false'}
                            style={{ height: 24, fontSize: 'var(--text-caption)', justifyContent: 'center' }}
                            onClick={() => {
                              setEditGoalWorkspaceMode('ssh');
                              setPickDirError(null);
                              void loadSshHosts().then((hosts) => {
                                if (editGoalSshTarget && hosts.length > 0 && !hosts.some((h) => h.alias === editGoalSshTarget)) {
                                  setEditGoalCustomSsh(true);
                                }
                              });
                            }}
                          >
                            远端 SSH
                          </button>
                        </div>
                        {editGoalWorkspaceMode === 'local' ? (
                          <>
                            <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                              <input
                                className="tf-input tf-mono"
                                style={{ fontSize: 'var(--text-caption)', flex: 1, minWidth: 0 }}
                                value={editGoalCwd}
                                onChange={(e) => setEditGoalCwd(e.target.value)}
                                placeholder="工作目录（必填）"
                                required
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
                              <div style={{ fontSize: 'var(--text-caption)', color: 'var(--color-danger)' }}>
                                {pickDirError}
                              </div>
                            )}
                          </>
                        ) : (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                            {sshHosts.length > 0 && !editGoalCustomSsh ? (
                              <select
                                className="tf-select tf-mono"
                                style={{ fontSize: 'var(--text-caption)' }}
                                aria-label="SSH 目标"
                                value={editGoalSshTarget}
                                onChange={(e) => {
                                  setSshTestResult(null);
                                  if (e.target.value === '__custom__') {
                                    setEditGoalCustomSsh(true);
                                    setEditGoalSshTarget('');
                                  } else {
                                    setEditGoalSshTarget(e.target.value);
                                  }
                                }}
                                required
                              >
                                <option value="">从 ~/.ssh/config 选择…</option>
                                {sshHosts.map((h) => (
                                  <option key={h.alias} value={h.alias}>
                                    {h.alias}
                                    {h.hostName && h.hostName !== h.alias
                                      ? ` (${h.user ? `${h.user}@` : ''}${h.hostName})`
                                      : ''}
                                  </option>
                                ))}
                                <option value="__custom__">+ 手动输入…</option>
                              </select>
                            ) : (
                              <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
                                <input
                                  className="tf-input tf-mono"
                                  style={{ fontSize: 'var(--text-caption)', flex: 1, minWidth: 0 }}
                                  placeholder="SSH 目标 (alias 或 user@host)"
                                  aria-label="SSH 目标"
                                  value={editGoalSshTarget}
                                  onChange={(e) => {
                                    setEditGoalSshTarget(e.target.value);
                                    setSshTestResult(null);
                                  }}
                                  required
                                />
                                {sshHosts.length > 0 && (
                                  <button
                                    type="button"
                                    className="tf-btn tf-btn-sm tf-btn-ghost"
                                    style={{ padding: '0 6px', flexShrink: 0 }}
                                    onClick={() => {
                                      setEditGoalCustomSsh(false);
                                      setEditGoalSshTarget('');
                                      setSshTestResult(null);
                                    }}
                                  >
                                    列表
                                  </button>
                                )}
                              </div>
                            )}
                            <input
                              className="tf-input tf-mono"
                              style={{ fontSize: 'var(--text-caption)' }}
                              placeholder="远端目录 (/path/to/repo)"
                              aria-label="远端目录"
                              value={editGoalRemoteCwd}
                              onChange={(e) => {
                                setEditGoalRemoteCwd(e.target.value);
                                setSshTestResult(null);
                              }}
                              required
                            />
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                              <button
                                type="button"
                                className="tf-btn tf-btn-sm"
                                disabled={!editGoalSshTarget.trim() || !editGoalRemoteCwd.trim() || testingSshTarget !== null}
                                onClick={() => void handleTestSsh('edit')}
                              >
                                {testingSshTarget === 'edit' ? '测试中…' : '测试连接'}
                              </button>
                              {sshTestResult?.target === 'edit' && sshTestResult.result.ok && (
                                <span
                                  className="tf-mono tf-clamp-1"
                                  title={sshTestResult.result.resolvedRemoteCwd}
                                  style={{ fontSize: 'var(--text-caption)', color: 'var(--color-ink)', minWidth: 0 }}
                                >
                                  已连通 ({sshTestResult.result.latencyMs}ms)
                                </span>
                              )}
                            </div>
                            {sshTestResult?.target === 'edit' && !sshTestResult.result.ok && (
                              <div style={{ fontSize: 'var(--text-caption)', color: 'var(--color-danger)', wordBreak: 'break-word' }}>
                                {sshTestResult.result.error}
                              </div>
                            )}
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
                            onClick={() => {
                              setEditingGoalId(null);
                              setSshTestResult(null);
                            }}
                          >
                            取消
                          </button>
                          <button
                            type="submit"
                            className="tf-btn tf-btn-sm tf-btn-primary"
                            disabled={
                              savingGoal ||
                              !editGoalTitle.trim() ||
                              (editGoalWorkspaceMode === 'ssh'
                                ? !editGoalSshTarget.trim() || !editGoalRemoteCwd.trim()
                                : !editGoalCwd.trim())
                            }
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
                        title={
                          g.remote
                            ? `${g.title}\nSSH ${g.remote.sshTarget}:${g.remote.remoteCwd}`
                            : g.title
                        }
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
                        {g.remote && <Terminal size={12} aria-label="远端 SSH 目标" style={{ flexShrink: 0, color: 'var(--color-muted)' }} />}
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
                    const isEditing = editingTaskId === t.id;
                    const isConfirmingDel = confirmDeleteTaskId === t.id;

                    if (isEditing) {
                      return (
                        <form
                          key={t.id}
                          onSubmit={handleSaveEditTask}
                          style={{
                            padding: 10,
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
                            placeholder="任务名称"
                            value={editTaskTitle}
                            onChange={(e) => setEditTaskTitle(e.target.value)}
                            autoFocus
                            required
                          />
                          <input
                            className="tf-input"
                            style={{ fontSize: 'var(--text-caption)' }}
                            placeholder="任务描述（可选）"
                            value={editTaskDesc}
                            onChange={(e) => setEditTaskDesc(e.target.value)}
                          />
                          <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
                            <button
                              type="button"
                              className="tf-btn tf-btn-sm tf-btn-ghost"
                              onClick={() => setEditingTaskId(null)}
                            >
                              取消
                            </button>
                            <button
                              type="submit"
                              className="tf-btn tf-btn-sm tf-btn-primary"
                              disabled={!editTaskTitle.trim() || savingTask}
                            >
                              {savingTask ? '保存…' : '保存'}
                            </button>
                          </div>
                        </form>
                      );
                    }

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
                          title={t.description ? `${t.title}\n${t.description}` : t.title}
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
                            gap: 6,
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

                        {!isConfirmingDel ? (
                          <div style={{ display: 'flex', alignItems: 'center', gap: 2, flexShrink: 0 }}>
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
                            <button
                              type="button"
                              className="tf-icon-btn"
                              style={{ width: 22, height: 22 }}
                              onClick={() => beginEditTask(t)}
                              aria-label={`编辑任务 ${t.title}`}
                              title="编辑任务"
                            >
                              <Pencil size={12} />
                            </button>
                            <button
                              type="button"
                              className="tf-icon-btn"
                              style={{ width: 22, height: 22 }}
                              onClick={() => setConfirmDeleteTaskId(t.id)}
                              aria-label={`删除任务 ${t.title}`}
                              title={taskPoints.length > 0 ? `删除任务（含 ${taskPoints.length} 个探索点）` : '删除任务'}
                            >
                              <Trash2 size={12} />
                            </button>
                          </div>
                        ) : (
                          <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                            <button
                              type="button"
                              className="tf-btn tf-btn-sm tf-btn-danger"
                              style={{ height: 24, padding: '0 6px', whiteSpace: 'nowrap' }}
                              title={taskPoints.length > 0 ? `将同时删除该任务下的 ${taskPoints.length} 个探索点` : '确认删除任务'}
                              onClick={async () => {
                                await onDeleteTask(t.id);
                                setConfirmDeleteTaskId(null);
                              }}
                            >
                              <Check size={12} />
                              删除
                            </button>
                            <button
                              type="button"
                              className="tf-icon-btn"
                              style={{ width: 24, height: 24 }}
                              onClick={() => setConfirmDeleteTaskId(null)}
                              aria-label="取消删除任务"
                            >
                              <X size={13} />
                            </button>
                          </div>
                        )}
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
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <button
              type="button"
              className="tf-btn"
              style={{ flexShrink: 0 }}
              onClick={onOpenSettings}
              aria-label="打开设置"
              title="全局默认与当前目标设置"
            >
              <Settings size={14} />
              <span>设置</span>
            </button>
            <button
              type="button"
              className="tf-btn"
              style={{ flex: 1, minWidth: 0 }}
              onClick={onOpenImportSession}
            >
              <Download size={14} />
              <span>导入本地会话</span>
            </button>
          </div>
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

function HarnessSummaryBar({
  harnesses,
  loaded,
  hasError,
  onOpenSettings,
}: {
  harnesses: HealthResponse['harnesses'];
  loaded: boolean;
  hasError: boolean;
  onOpenSettings: () => void;
}) {
  const ready = harnesses.filter((h) => h.available);
  const total = harnesses.length;
  const readyNames = ready.map((h) => getHarnessShortName(h.kind));

  let summaryText: string;
  if (!loaded) {
    summaryText = hasError ? '执行器未连接' : '检测执行器…';
  } else if (readyNames.length === 0) {
    summaryText = '无可用执行器';
  } else if (readyNames.length <= 2) {
    summaryText = readyNames.join(' · ');
  } else {
    summaryText = `${readyNames.slice(0, 2).join(' · ')} +${readyNames.length - 2}`;
  }

  const dotStyle = !loaded && !hasError
    ? { background: 'transparent', border: '1.5px solid var(--color-faint)' }
    : hasError || (loaded && ready.length === 0)
      ? { background: 'transparent', border: '1.5px solid var(--color-danger)' }
      : ready.length === total
        ? { background: 'var(--color-done)' }
        : { background: 'var(--color-stale)' };

  const tooltipLines = harnesses.map((h) => {
    const label = getHarnessShortName(h.kind);
    return h.available
      ? `${label}：就绪${h.version ? ` (${h.version})` : ''}${h.defaultModel ? ` · 默认 ${h.defaultModel}` : ''}`
      : `${label}：离线${h.detail ? `（${h.detail}）` : ''}`;
  });
  const titleText = [
    ...(tooltipLines.length ? tooltipLines : ['正在检测本地执行器']),
    '点击打开设置查看详情或重新检测',
  ].join('\n');

  return (
    <button
      type="button"
      className="tf-harness-summary"
      title={titleText}
      aria-label="查看本地执行器状态"
      aria-haspopup="dialog"
      onClick={onOpenSettings}
    >
      <span className="tf-harness-summary-left">
        <span className="tf-dot" style={dotStyle} aria-hidden="true" />
        <span
          className="tf-mono tf-clamp-1"
          style={{
            color: loaded && ready.length === 0 ? 'var(--color-danger)' : 'var(--color-body)',
            fontWeight: 500,
          }}
        >
          {summaryText}
        </span>
      </span>
      <span className="tf-harness-summary-right tf-mono tf-tabular">
        <span>{loaded && total > 0 ? `${ready.length}/${total}` : '—'}</span>
        <ChevronRight size={12} aria-hidden="true" />
      </span>
    </button>
  );
}

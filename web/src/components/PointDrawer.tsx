import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  GitFork,
  Loader2,
  Lock,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Square,
  Terminal,
  Trash2,
  Unlock,
  X,
} from 'lucide-react';
import type {
  CrossReadRecord,
  Edge,
  HarnessKind,
  HarnessStatus,
  Point,
  PointConclusion,
  PointContextPlan,
  ReasoningEffort,
  Run,
  SessionEvent,
  SessionView,
  Task,
} from '../../../shared/types.ts';
import {
  fetchPointContext,
  fetchPointSession,
  formatDuration,
  formatRelativeTime,
  getErrorMessage,
} from '../lib/api.ts';
import { markdownPreview, MarkdownView } from './MarkdownView.tsx';
import {
  computeStaleBlastRadius,
  getHarnessDisplayName,
  getHarnessShortName,
  getStatusPresentation,
  isPointLive,
} from '../lib/layout.ts';

interface PointDrawerProps {
  point: Point;
  task: Task | undefined;
  allPoints: Point[];
  edges: Edge[];
  runs: Run[];
  crossReads: CrossReadRecord[];
  liveRunIds: string[];
  harnesses: HarnessStatus[];
  defaultEffort?: ReasoningEffort;
  initialTab: 'overview' | 'session';
  liveEventTick: number;
  jumpBackPoint: { id: string; title: string } | null;
  onJumpBack: () => void;
  onNavigatePoint: (
    pointId: string,
    tab?: 'overview' | 'session',
    recordBack?: boolean,
  ) => void;
  onClose: () => void;
  onUpdatePoint: (
    pointId: string,
    body: {
      title?: string;
      prompt?: string;
      lockedByHuman?: boolean;
      harness?: HarnessKind;
      model?: string | null;
      conclusion?: PointConclusion | null;
    },
  ) => Promise<void>;
  onDeletePoint: (pointId: string) => Promise<void>;
  onAnswerPoint: (
    pointId: string,
    body: { answer: string; rerunPoint?: boolean },
  ) => Promise<void>;
  onRunPoint: (
    pointId: string,
    body?: {
      mode?: 'auto' | 'fresh' | 'resume';
      harness?: HarnessKind;
      model?: string;
      inheritFromPointId?: string | null;
    },
  ) => Promise<void>;
  onStopPoint: (pointId: string) => Promise<void>;
  onForkPoint: (pointId: string) => Promise<void>;
  onCreateEdge: (body: {
    fromPointId: string;
    toPointId: string;
  }) => Promise<void>;
  onDeleteEdge: (edgeId: string) => Promise<void>;
}

const SESSION_PAGE_LIMIT = 80;
const SESSION_STRATEGY_LABEL: Record<PointContextPlan['sessionStrategy'], string> = {
  fork_upstream: '分叉继承',
  append_upstream: '同线程续接',
  resume_self: '续跑本点',
  fresh: '洁净新会话',
};

export function PointDrawer({
  point,
  task,
  allPoints,
  edges,
  runs,
  crossReads,
  liveRunIds,
  harnesses,
  defaultEffort = 'high',
  initialTab,
  liveEventTick,
  jumpBackPoint,
  onJumpBack,
  onNavigatePoint,
  onClose,
  onUpdatePoint,
  onDeletePoint,
  onAnswerPoint,
  onRunPoint,
  onStopPoint,
  onForkPoint,
  onCreateEdge,
  onDeleteEdge,
}: PointDrawerProps) {
  const [tab, setTab] = useState<'overview' | 'session'>(initialTab);

  // Sync tab when caller explicitly switches point with a target tab
  useEffect(() => {
    setTab(initialTab);
  }, [point.id, initialTab]);

  const live = isPointLive(point, liveRunIds);
  const statusMeta = getStatusPresentation(point.status, live);
  const latestRun = runs[0];

  const pointsById = useMemo(
    () => new Map(allPoints.map((p) => [p.id, p])),
    [allPoints],
  );

  // Downstream stale blast radius
  const blastIds = useMemo(
    () => computeStaleBlastRadius(point.id, edges),
    [point.id, edges],
  );
  const blastPoints = useMemo(
    () =>
      [...blastIds]
        .map((id) => pointsById.get(id))
        .filter((p): p is Point => Boolean(p)),
    [blastIds, pointsById],
  );

  // Inline title editing
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(point.title);
  useEffect(() => {
    setTitleDraft(point.title);
    setEditingTitle(false);
  }, [point.id, point.title]);

  const commitTitle = async () => {
    const trimmed = titleDraft.trim();
    setEditingTitle(false);
    if (!trimmed || trimmed === point.title) {
      setTitleDraft(point.title);
      return;
    }
    await onUpdatePoint(point.id, { title: trimmed });
  };

  // Unified intent/brief editing + human lock toggle
  const [promptDraft, setPromptDraft] = useState(point.prompt);
  const [savingPrompt, setSavingPrompt] = useState(false);
  const [togglingLock, setTogglingLock] = useState(false);
  useEffect(() => {
    setPromptDraft(point.prompt);
  }, [point.id, point.prompt]);
  const promptDirty = promptDraft !== point.prompt;

  // Context composition & KV-cache inheritance preview
  const [contextMode, setContextMode] = useState<PointContextPlan['requestedMode']>('auto');
  const runContextMode = contextMode === 'resume' && !point.nativeSessionId ? 'auto' : contextMode;
  const [contextPlan, setContextPlan] = useState<PointContextPlan | null>(null);
  const cacheAttempted = contextPlan?.kvCacheAttempted ?? contextPlan?.kvCacheReuse;
  const [showCompiledPrompt, setShowCompiledPrompt] = useState(false);
  const [promptViewSource, setPromptViewSource] = useState<'next' | 'last'>('next');

  useEffect(() => {
    setContextMode('auto');
    setContextPlan(null);
    setShowCompiledPrompt(false);
    setPromptViewSource('next');
  }, [point.id]);

  useEffect(() => {
    let cancelled = false;
    void fetchPointContext(point.id, {
      mode: runContextMode,
      harness: point.harness,
    })
      .then((plan) => {
        if (!cancelled) setContextPlan(plan);
      })
      .catch(() => {
        if (!cancelled) setContextPlan(null);
      });
    return () => {
      cancelled = true;
    };
  }, [point.id, point.harness, allPoints, edges, runs.length, runContextMode]);

  // Conclusion editing
  const [editingConclusion, setEditingConclusion] = useState(false);
  const [conclusionDraft, setConclusionDraft] = useState(
    point.conclusion?.summary ?? '',
  );
  const [savingConclusion, setSavingConclusion] = useState(false);
  useEffect(() => {
    setConclusionDraft(point.conclusion?.summary ?? '');
    setEditingConclusion(false);
  }, [point.id, point.conclusion?.summary]);

  // Needs-human inline form
  const [answerDraft, setAnswerDraft] = useState('');
  const [answeringMode, setAnsweringMode] = useState<'save' | 'rerun' | null>(
    null,
  );
  useEffect(() => {
    setAnswerDraft('');
    setAnsweringMode(null);
  }, [point.id, point.pendingQuestion?.askedAt]);

  // Upstream link picker
  const [selectedUpstreamId, setSelectedUpstreamId] = useState('');
  const [addingEdge, setAddingEdge] = useState(false);
  useEffect(() => {
    setSelectedUpstreamId('');
  }, [point.id]);

  // Header action states
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  useEffect(() => {
    setConfirmDelete(false);
  }, [point.id]);

  const upstreamEdges = useMemo(
    () => edges.filter((e) => e.toPointId === point.id),
    [edges, point.id],
  );
  const downstreamEdges = useMemo(
    () => edges.filter((e) => e.fromPointId === point.id),
    [edges, point.id],
  );
  const availableUpstreamPoints = useMemo(() => {
    const linkedUpstream = new Set(upstreamEdges.map((e) => e.fromPointId));
    return allPoints.filter(
      (p) => p.id !== point.id && !linkedUpstream.has(p.id),
    );
  }, [allPoints, upstreamEdges, point.id]);

  const harnessInfo = harnesses.find((h) => h.kind === point.harness);
  const modelOptions = harnessInfo?.models ?? [];

  const handleToggleLock = async () => {
    if (togglingLock) return;
    setTogglingLock(true);
    try {
      await onUpdatePoint(point.id, { lockedByHuman: !point.lockedByHuman });
    } finally {
      setTogglingLock(false);
    }
  };

  const handleSavePrompt = async () => {
    if (!promptDirty || savingPrompt) return;
    setSavingPrompt(true);
    try {
      await onUpdatePoint(point.id, {
        prompt: promptDraft,
        lockedByHuman: true,
      });
    } finally {
      setSavingPrompt(false);
    }
  };

  const handleSaveConclusion = async (e: React.FormEvent) => {
    e.preventDefault();
    if (savingConclusion) return;
    setSavingConclusion(true);
    try {
      const nextSummary = conclusionDraft.trim();
      const nextConclusion: PointConclusion | null = nextSummary
        ? {
            summary: nextSummary,
            artifacts: point.conclusion?.artifacts ?? [],
            highlights: point.conclusion?.highlights ?? [],
            updatedAt: new Date().toISOString(),
            source: 'human_edit',
          }
        : null;
      await onUpdatePoint(point.id, { conclusion: nextConclusion });
      setEditingConclusion(false);
    } finally {
      setSavingConclusion(false);
    }
  };

  const handleAddUpstreamEdge = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedUpstreamId || addingEdge) return;
    setAddingEdge(true);
    try {
      await onCreateEdge({
        fromPointId: selectedUpstreamId,
        toPointId: point.id,
      });
      setSelectedUpstreamId('');
    } finally {
      setAddingEdge(false);
    }
  };

  const handleSubmitAnswer = async (rerunPoint: boolean) => {
    const text = answerDraft.trim();
    if (!text || answeringMode !== null) return;
    setAnsweringMode(rerunPoint ? 'rerun' : 'save');
    try {
      await onAnswerPoint(point.id, {
        answer: text,
        rerunPoint,
      });
      setAnswerDraft('');
    } finally {
      setAnsweringMode(null);
    }
  };

  return (
    <aside
      className="tf-drawer"
      aria-label={`探索点详情：${point.title}`}
    >
      {/* Jump-Back Breadcrumb — Only appears after jumping from another point */}
      {jumpBackPoint && (
        <div
          style={{
            padding: '6px 16px',
            borderBottom: '1px solid var(--color-border)',
            background: 'var(--color-canvas)',
            display: 'flex',
            alignItems: 'center',
          }}
        >
          <button
            type="button"
            className="tf-btn tf-btn-sm tf-btn-ghost"
            style={{ height: 24, padding: '0 6px' }}
            onClick={onJumpBack}
          >
            <ArrowLeft size={13} />
            <span className="tf-clamp-1">返回 {jumpBackPoint.title}</span>
          </button>
        </div>
      )}

      {/* Drawer Header */}
      <div
        style={{
          padding: '14px 16px 12px',
          borderBottom: '1px solid var(--color-border)',
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
          flexShrink: 0,
        }}
      >
        {/* Row 1: Editable Title + Close */}
        <div
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            justifyContent: 'space-between',
            gap: 8,
          }}
        >
          <div style={{ flex: 1, minWidth: 0 }}>
            {editingTitle ? (
              <input
                className="tf-input"
                style={{ fontWeight: 600, fontSize: 'var(--text-lead)' }}
                value={titleDraft}
                onChange={(e) => setTitleDraft(e.target.value)}
                onBlur={() => void commitTitle()}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void commitTitle();
                  } else if (e.key === 'Escape') {
                    e.stopPropagation();
                    setTitleDraft(point.title);
                    setEditingTitle(false);
                  }
                }}
                autoFocus
                aria-label="编辑探索点标题"
              />
            ) : (
              <button
                type="button"
                onClick={() => setEditingTitle(true)}
                title="点击编辑标题"
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  maxWidth: '100%',
                  border: 'none',
                  background: 'transparent',
                  padding: '2px 0',
                  textAlign: 'left',
                  cursor: 'pointer',
                  fontSize: 'var(--text-lead)',
                  fontWeight: 600,
                  color: 'var(--color-ink)',
                }}
              >
                <span className="tf-clamp-2">{point.title}</span>
                <Pencil
                  size={13}
                  style={{ color: 'var(--color-muted)', flexShrink: 0 }}
                />
              </button>
            )}

            <div
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                gap: 6,
                marginTop: 6,
              }}
            >
              <span className={`tf-badge ${statusMeta.badgeClass}`}>
                <span className={`tf-dot ${statusMeta.dotClass}`} />
                <span>{statusMeta.label}</span>
              </span>
              <span className="tf-badge tf-mono tf-tabular">
                v{point.version}
              </span>
              {task && (
                <span
                  style={{
                    fontSize: 'var(--text-caption)',
                    color: 'var(--color-muted)',
                  }}
                >
                  {task.title}
                </span>
              )}
            </div>
          </div>

          <button
            type="button"
            className="tf-icon-btn"
            onClick={onClose}
            aria-label="关闭探索点面板"
            title="关闭 (Esc)"
          >
            <X size={16} />
          </button>
        </div>

        {/* Row 2: Harness & Model Switcher + Execution Controls */}
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <select
              className="tf-select tf-mono"
              style={{ width: 106, height: 28, fontSize: 'var(--text-caption)' }}
              value={point.harness}
              disabled={live}
              onChange={(e) =>
                void onUpdatePoint(point.id, {
                  harness: e.target.value as HarnessKind,
                  model: null,
                })
              }
              aria-label="切换执行器"
            >
              <option value="codex">{getHarnessDisplayName('codex')}</option>
              <option value="agy">{getHarnessDisplayName('agy')}</option>
            </select>

            <select
              className="tf-select tf-mono"
              style={{
                width: 148,
                height: 28,
                fontSize: 'var(--text-caption)',
              }}
              value={point.model ?? ''}
              disabled={live}
              onChange={(e) =>
                void onUpdatePoint(point.id, {
                  model: e.target.value || null,
                })
              }
              aria-label="选择模型"
            >
              <option value="">
                默认 ({defaultEffort}
                {harnessInfo?.defaultModel ? ` · ${harnessInfo.defaultModel}` : ''})
              </option>
              {modelOptions.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
              {point.model && !modelOptions.includes(point.model) && (
                <option value={point.model}>{point.model}</option>
              )}
            </select>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            {live ? (
              <button
                type="button"
                className="tf-btn tf-btn-sm tf-btn-danger"
                disabled={actionBusy !== null}
                onClick={async () => {
                  setActionBusy('stop');
                  try {
                    await onStopPoint(point.id);
                  } finally {
                    setActionBusy(null);
                  }
                }}
              >
                {actionBusy === 'stop' ? (
                  <Loader2 size={12} className="animate-spin" />
                ) : (
                  <Square size={12} />
                )}
                <span>停止</span>
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className="tf-btn tf-btn-sm tf-btn-primary"
                  disabled={actionBusy !== null}
                  onClick={async () => {
                    setActionBusy('run');
                    try {
                      await onRunPoint(point.id, { mode: runContextMode });
                    } finally {
                      setActionBusy(null);
                    }
                  }}
                  title={
                    cacheAttempted
                      ? '尝试复用 KV Cache，实际命中以运行遥测为准'
                      : '以洁净会话运行当前探索点'
                  }
                >
                  {actionBusy === 'run' ? (
                    <Loader2 size={12} className="animate-spin" />
                  ) : (
                    <Play size={12} />
                  )}
                  <span>运行</span>
                </button>

                {(point.nativeSessionId || runs.length > 0) && (
                  <button
                    type="button"
                    className="tf-btn tf-btn-sm"
                    disabled={actionBusy !== null}
                    onClick={async () => {
                      setActionBusy('resume');
                      try {
                        await onRunPoint(point.id, { mode: 'resume' });
                      } finally {
                        setActionBusy(null);
                      }
                    }}
                    title="在已有原生会话上续跑"
                  >
                    {actionBusy === 'resume' ? (
                      <Loader2 size={12} className="animate-spin" />
                    ) : (
                      <RotateCcw size={12} />
                    )}
                    <span>续跑</span>
                  </button>
                )}
              </>
            )}

            <button
              type="button"
              className="tf-btn tf-btn-sm"
              disabled={actionBusy !== null}
              onClick={async () => {
                setActionBusy('fork');
                try {
                  await onForkPoint(point.id);
                } finally {
                  setActionBusy(null);
                }
              }}
              title="分叉为平行对比探索点"
            >
              {actionBusy === 'fork' ? (
                <Loader2 size={12} className="animate-spin" />
              ) : (
                <GitFork size={12} />
              )}
              <span>分叉</span>
            </button>

            {confirmDelete ? (
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <button
                  type="button"
                  className="tf-btn tf-btn-sm tf-btn-danger"
                  disabled={actionBusy !== null}
                  onClick={async () => {
                    setActionBusy('delete');
                    try {
                      await onDeletePoint(point.id);
                    } finally {
                      setActionBusy(null);
                    }
                  }}
                >
                  确认删
                </button>
                <button
                  type="button"
                  className="tf-icon-btn"
                  style={{ width: 26, height: 26 }}
                  onClick={() => setConfirmDelete(false)}
                  aria-label="取消删除"
                >
                  <X size={13} />
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="tf-icon-btn"
                style={{ width: 28, height: 28 }}
                disabled={live || actionBusy !== null}
                onClick={() => setConfirmDelete(true)}
                aria-label="删除探索点"
                title={live ? '运行中无法删除' : '删除探索点'}
              >
                <Trash2 size={14} />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Contextual State Banners (Shown ONLY when applicable) */}
      {point.status === 'needs_human' && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void handleSubmitAnswer(true);
          }}
          style={{
            padding: '12px 16px',
            borderBottom: '1px solid var(--color-border)',
            background: 'var(--color-warning-soft)',
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            flexShrink: 0,
          }}
        >
          <div style={{ fontWeight: 600, fontSize: 'var(--text-caption)', color: 'var(--color-stale)' }}>
            待人工拍板
          </div>
          <div style={{ lineHeight: 'var(--leading-prose)', whiteSpace: 'pre-wrap' }}>
            {point.pendingQuestion?.question || 'Agent 请求你的决策后继续。'}
          </div>
          {point.pendingQuestion && point.pendingQuestion.options.length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {point.pendingQuestion.options.map((opt, i) => (
                <button
                  key={i}
                  type="button"
                  className={`tf-btn tf-btn-sm ${answerDraft === opt ? 'tf-btn-primary' : ''}`}
                  onClick={() => setAnswerDraft(opt)}
                >
                  {opt}
                </button>
              ))}
            </div>
          )}
          <textarea
            className="tf-textarea"
            rows={2}
            placeholder="输入决策答复…"
            value={answerDraft}
            onChange={(e) => setAnswerDraft(e.target.value)}
            required
          />
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
            }}
          >
            <span
              style={{
                fontSize: 'var(--text-caption)',
                color: blastPoints.length > 0 ? 'var(--color-stale)' : 'var(--color-muted)',
              }}
            >
              {blastPoints.length > 0
                ? `确认后自动锁定，并使 ${blastPoints.length} 个下游点标为需重算`
                : '确认后将自动锁定该探索点'}
            </span>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <button
                type="button"
                className="tf-btn tf-btn-sm"
                disabled={!answerDraft.trim() || answeringMode !== null}
                onClick={() => void handleSubmitAnswer(false)}
              >
                {answeringMode === 'save' ? (
                  <Loader2 size={12} className="animate-spin" />
                ) : null}
                <span>确认决定</span>
              </button>
              <button
                type="submit"
                className="tf-btn tf-btn-sm tf-btn-primary"
                disabled={!answerDraft.trim() || answeringMode !== null}
              >
                {answeringMode === 'rerun' ? (
                  <Loader2 size={12} className="animate-spin" />
                ) : null}
                <span>确认并继续执行</span>
              </button>
            </div>
          </div>
        </form>
      )}

      {point.status === 'stale' && (
        <div
          style={{
            padding: '10px 16px',
            borderBottom: '1px dashed var(--color-stale)',
            background: 'var(--color-stale-soft)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            flexShrink: 0,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8, minWidth: 0 }}>
            <AlertTriangle
              size={15}
              style={{ color: 'var(--color-stale)', flexShrink: 0, marginTop: 2 }}
            />
            <div style={{ fontSize: 'var(--text-caption)', color: 'var(--color-ink)', lineHeight: 1.45 }}>
              <strong>已过期：</strong>
              {point.staleReason || '上游探索点已更新，建议重新计算以同步最新上下文。'}
            </div>
          </div>
          <button
            type="button"
            className="tf-btn tf-btn-sm tf-btn-stale"
            disabled={actionBusy !== null}
            onClick={async () => {
              setActionBusy('rerun-stale');
              try {
                await onRunPoint(point.id, { mode: 'fresh' });
              } finally {
                setActionBusy(null);
              }
            }}
          >
            <RefreshCw size={12} />
            <span>重跑</span>
          </button>
        </div>
      )}

      {point.status === 'failed' && (
        <div
          style={{
            padding: '10px 16px',
            borderBottom: '1px solid var(--color-danger)',
            background: 'var(--color-danger-soft)',
            display: 'flex',
            alignItems: 'flex-start',
            justifyContent: 'space-between',
            gap: 10,
            flexShrink: 0,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8, minWidth: 0 }}>
            <AlertCircle
              size={15}
              style={{ color: 'var(--color-danger)', flexShrink: 0, marginTop: 2 }}
            />
            <div
              className="tf-mono"
              style={{
                fontSize: 'var(--text-caption)',
                color: 'var(--color-danger)',
                wordBreak: 'break-word',
              }}
            >
              {latestRun?.error || '上次运行失败，请切换到 Session 透视查看详细错误。'}
            </div>
          </div>
          <button
            type="button"
            className="tf-btn tf-btn-sm"
            onClick={() => void onRunPoint(point.id, { mode: 'fresh' })}
          >
            重试
          </button>
        </div>
      )}

      {/* Drawer Tab Bar */}
      <div
        role="tablist"
        aria-label="探索点视角切换"
        style={{
          display: 'flex',
          padding: '0 16px',
          gap: 16,
          borderBottom: '1px solid var(--color-border)',
          flexShrink: 0,
        }}
      >
        <DrawerTabButton
          active={tab === 'overview'}
          onClick={() => setTab('overview')}
        >
          详情
        </DrawerTabButton>
        <DrawerTabButton
          active={tab === 'session'}
          onClick={() => setTab('session')}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <span>Session</span>
            {live && <span className="tf-dot tf-dot-running-live" />}
          </span>
        </DrawerTabButton>
      </div>

      {/* Tab 1: Details */}
      {tab === 'overview' && (
        <div
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: 'auto',
            padding: '16px',
            display: 'flex',
            flexDirection: 'column',
            gap: 20,
          }}
        >
          {latestRun?.usage && <RunTelemetry run={latestRun} latest />}
          {/* Unified Intent & Requirements + Quiet Human Lock */}
          <section style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
              }}
            >
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                <label
                  htmlFor="drawer-prompt"
                  style={{
                    fontWeight: 600,
                    fontSize: 'var(--text-caption)',
                    color: 'var(--color-body)',
                  }}
                >
                  意图与要求
                </label>
                <button
                  type="button"
                  className={`tf-badge ${point.lockedByHuman ? 'tf-badge-lock' : 'tf-badge-draft'}`}
                  style={{ height: 22, padding: '0 7px' }}
                  disabled={togglingLock}
                  onClick={() => void handleToggleLock()}
                  title={
                    point.lockedByHuman
                      ? '人工确认内容，AI 规划不会静默覆盖；点击可解锁'
                      : 'AI 自动生成的草稿，规划时可更新；点击可锁定'
                  }
                  aria-pressed={point.lockedByHuman}
                >
                  {point.lockedByHuman ? (
                    <>
                      <Lock size={11} />
                      <span>已锁定</span>
                    </>
                  ) : (
                    <>
                      <Unlock size={11} />
                      <span>AI 草稿</span>
                    </>
                  )}
                </button>
              </div>
              {promptDirty && (
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <button
                    type="button"
                    className="tf-btn tf-btn-sm tf-btn-ghost"
                    onClick={() => setPromptDraft(point.prompt)}
                  >
                    撤销
                  </button>
                  <button
                    type="button"
                    className="tf-btn tf-btn-sm tf-btn-primary"
                    disabled={savingPrompt}
                    onClick={() => void handleSavePrompt()}
                  >
                    {savingPrompt ? '保存…' : '保存'}
                  </button>
                </div>
              )}
            </div>
            <textarea
              id="drawer-prompt"
              className="tf-textarea"
              rows={5}
              placeholder="描述这个探索点的目标、边界要求与期望产出…"
              value={promptDraft}
              onChange={(e) => setPromptDraft(e.target.value)}
            />
            {promptDirty && blastPoints.length > 0 && (
              <div style={{ fontSize: 'var(--text-caption)', color: 'var(--color-stale)' }}>
                保存后将使 {blastPoints.length} 个下游点标为需重算
              </div>
            )}
          </section>

          {/* Conclusion & Artifacts */}
          <section
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
              paddingTop: 14,
              borderTop: '1px solid var(--color-border)',
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
              }}
            >
              <span style={{ fontWeight: 600, fontSize: 'var(--text-caption)', color: 'var(--color-body)' }}>
                结论与产物
              </span>
              <button
                type="button"
                className="tf-btn tf-btn-sm tf-btn-ghost"
                onClick={() => setEditingConclusion((v) => !v)}
              >
                <Pencil size={12} />
                <span>{editingConclusion ? '取消' : '编辑结论'}</span>
              </button>
            </div>

            {editingConclusion ? (
              <form
                onSubmit={handleSaveConclusion}
                style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
              >
                <textarea
                  className="tf-textarea"
                  rows={4}
                  value={conclusionDraft}
                  onChange={(e) => setConclusionDraft(e.target.value)}
                  placeholder="撰写或修正该探索点的核心结论…"
                />
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                  <button
                    type="button"
                    className="tf-btn tf-btn-sm tf-btn-ghost"
                    onClick={() => setEditingConclusion(false)}
                  >
                    取消
                  </button>
                  <button
                    type="submit"
                    className="tf-btn tf-btn-sm tf-btn-primary"
                    disabled={savingConclusion}
                  >
                    {savingConclusion ? '保存…' : '保存结论'}
                  </button>
                </div>
              </form>
            ) : point.conclusion ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <MarkdownView text={point.conclusion.summary} />

                {point.conclusion.highlights.length > 0 && (
                  <ul
                    style={{
                      margin: 0,
                      paddingLeft: 18,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 4,
                      color: 'var(--color-body)',
                      lineHeight: 1.55,
                    }}
                  >
                    {point.conclusion.highlights.map((h, i) => (
                      <li key={i}>{h}</li>
                    ))}
                  </ul>
                )}

                {point.conclusion.artifacts.length > 0 && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                    {point.conclusion.artifacts.map((art, i) => (
                      <span
                        key={i}
                        className="tf-badge tf-mono"
                        style={{ maxWidth: '100%' }}
                        title={art}
                      >
                        <span className="tf-clamp-1">{art}</span>
                      </span>
                    ))}
                  </div>
                )}

                <div
                  className="tf-mono"
                  style={{
                    fontSize: 'var(--text-caption)',
                    color: 'var(--color-muted)',
                  }}
                >
                  来源 {point.conclusion.source} · 更新于{' '}
                  {formatRelativeTime(point.conclusion.updatedAt)}
                </div>
              </div>
            ) : (
              <div
                style={{
                  fontSize: 'var(--text-caption)',
                  color: 'var(--color-muted)',
                }}
              >
                尚无产出结论，点击上方「运行」开始探索。
              </div>
            )}
          </section>

          {/* Context Composition & KV-Cache Strategy — Shown when upstreams or prior run exist */}
          {contextPlan && (contextPlan.upstreams.length > 0 || contextPlan.lastRunPrompt || point.nativeSessionId) && (
            <section
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: 10,
                paddingTop: 14,
                borderTop: '1px solid var(--color-border)',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                }}
              >
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                  <span style={{ fontWeight: 600, fontSize: 'var(--text-caption)', color: 'var(--color-body)' }}>
                    上下文构成
                  </span>
                  <span className="tf-badge" title={contextPlan.strategySummary}>
                    {SESSION_STRATEGY_LABEL[contextPlan.sessionStrategy]}
                    {cacheAttempted && ' · 尝试复用 KV Cache'}
                  </span>
                </div>

                {(point.nativeSessionId || contextPlan.upstreams.some((u) => u.hasNativeSession && u.harness === point.harness)) && (
                  <div className="tf-segmented" role="group" aria-label="会话上下文模式">
                    {(['auto', 'fresh', 'resume'] as const).map((mode) => (
                      (mode !== 'resume' || point.nativeSessionId) && (
                        <button
                          key={mode}
                          type="button"
                          className="tf-segmented-item"
                          aria-pressed={runContextMode === mode}
                          data-active={runContextMode === mode}
                          onClick={() => setContextMode(mode)}
                        >
                          {{ auto: '自动', fresh: '洁净新建', resume: '续跑本点' }[mode]}
                        </button>
                      )
                    ))}
                  </div>
                )}
              </div>

              {(contextPlan.hasSelfSyncDelta || contextPlan.upstreams.some((up) => up.hasSyncDelta)) && (
                <div>
                  <span className="tf-badge tf-badge-xread">已注入人工修订增量（Sync Delta）</span>
                  {contextPlan.hasSelfSyncDelta && <span className="tf-context-reason"> · 本点</span>}
                </div>
              )}

              {contextPlan.upstreams.length > 0 && (
                <div className="tf-context-list">
                  {contextPlan.upstreams.map((up) => (
                    <div key={up.pointId}>
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 8,
                        }}
                      >
                        <button
                          type="button"
                          onClick={() => onNavigatePoint(up.pointId, 'overview', true)}
                          className="tf-clamp-1"
                          style={{
                            border: 'none',
                            background: 'transparent',
                            padding: 0,
                            cursor: 'pointer',
                            color: 'var(--color-ink)',
                            fontWeight: 500,
                            fontSize: 'var(--text-caption)',
                            textAlign: 'left',
                            flex: 1,
                            minWidth: 0,
                          }}
                          title={`跳转到 ${up.title}`}
                        >
                          {up.title}
                        </button>
                        <span
                          className={`tf-badge ${
                            up.delivery === 'inherited_prefix'
                              ? 'tf-badge-done'
                              : up.delivery === 'card_and_read'
                                ? 'tf-badge-xread'
                                : ''
                          }`}
                          style={{ height: 20, padding: '0 6px', flexShrink: 0 }}
                        >
                          {up.delivery === 'inherited_prefix'
                            ? SESSION_STRATEGY_LABEL[contextPlan.sessionStrategy]
                            : up.delivery === 'inline_text'
                              ? '直接内联文本'
                              : '摘要 + 按需跨读'}
                        </span>
                      </div>
                      <div className="tf-context-reason">{up.reason}</div>
                      {up.hasSyncDelta && (
                        <div className="tf-context-reason">Sync Delta · {up.syncDeltaReason || '已同步上游修订'}</div>
                      )}
                    </div>
                  ))}
                </div>
              )}

              <div>
                <button
                  type="button"
                  className="tf-btn tf-btn-sm tf-btn-ghost"
                  style={{ padding: '0 6px' }}
                  onClick={() => setShowCompiledPrompt((v) => !v)}
                >
                  {showCompiledPrompt ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  <span>{showCompiledPrompt ? '收起输入 Prompt 原文' : '查看输入 Prompt 原文'}</span>
                </button>

                {showCompiledPrompt && (
                  <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {contextPlan.lastRunPrompt && (
                      <div style={{ display: 'flex', gap: 6 }}>
                        <button
                          type="button"
                          className="tf-btn tf-btn-sm"
                          style={{
                            height: 24,
                            background:
                              promptViewSource === 'next' ? 'var(--color-surface-soft)' : 'transparent',
                          }}
                          onClick={() => setPromptViewSource('next')}
                        >
                          下次运行预编译
                        </button>
                        <button
                          type="button"
                          className="tf-btn tf-btn-sm"
                          style={{
                            height: 24,
                            background:
                              promptViewSource === 'last' ? 'var(--color-surface-soft)' : 'transparent',
                          }}
                          onClick={() => setPromptViewSource('last')}
                        >
                          上次运行实际输入
                        </button>
                      </div>
                    )}
                    <pre
                      className="tf-md-pre tf-mono"
                      style={{ maxHeight: 240, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}
                    >
                      {promptViewSource === 'last' && contextPlan.lastRunPrompt
                        ? contextPlan.lastRunPrompt
                        : contextPlan.compiledPrompt}
                    </pre>
                  </div>
                )}
              </div>
            </section>
          )}

          {/* Upstream / Downstream Links — Single Relation, Ultra-Clean Pills */}
          <section
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
              paddingTop: 14,
              borderTop: '1px solid var(--color-border)',
            }}
          >
            <span style={{ fontWeight: 600, fontSize: 'var(--text-caption)', color: 'var(--color-body)' }}>
              上下游关联
            </span>

            {upstreamEdges.length === 0 && downstreamEdges.length === 0 ? (
              <div
                style={{
                  fontSize: 'var(--text-caption)',
                  color: 'var(--color-muted)',
                }}
              >
                暂无关联节点
              </div>
            ) : (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {upstreamEdges.map((edge) => {
                  const peer = pointsById.get(edge.fromPointId);
                  return (
                    <LinkPill
                      key={edge.id}
                      direction="前置"
                      peerTitle={peer?.title ?? edge.fromPointId}
                      onJump={() => onNavigatePoint(edge.fromPointId, 'overview', true)}
                      onDelete={() => void onDeleteEdge(edge.id)}
                    />
                  );
                })}
                {downstreamEdges.map((edge) => {
                  const peer = pointsById.get(edge.toPointId);
                  return (
                    <LinkPill
                      key={edge.id}
                      direction="下游"
                      peerTitle={peer?.title ?? edge.toPointId}
                      onJump={() => onNavigatePoint(edge.toPointId, 'overview', true)}
                      onDelete={() => void onDeleteEdge(edge.id)}
                    />
                  );
                })}
              </div>
            )}

            {availableUpstreamPoints.length > 0 && (
              <form
                onSubmit={handleAddUpstreamEdge}
                style={{ display: 'flex', alignItems: 'center', gap: 6 }}
              >
                <select
                  className="tf-select"
                  style={{ flex: 1, height: 30, fontSize: 'var(--text-caption)' }}
                  value={selectedUpstreamId}
                  onChange={(e) => setSelectedUpstreamId(e.target.value)}
                  aria-label="选择前置探索点"
                >
                  <option value="">选择前置探索点…</option>
                  {availableUpstreamPoints.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.title}
                    </option>
                  ))}
                </select>
                <button
                  type="submit"
                  className="tf-btn tf-btn-sm"
                  disabled={!selectedUpstreamId || addingEdge}
                >
                  <Plus size={12} />
                  <span>{addingEdge ? '关联…' : '关联'}</span>
                </button>
              </form>
            )}
          </section>
        </div>
      )}

      {tab === 'session' && (
        <SessionPanel
          key={point.id}
          point={point}
          runs={runs}
          liveRunIds={liveRunIds}
          liveEventTick={liveEventTick}
          crossReads={crossReads}
          pointsById={pointsById}
          onNavigatePoint={onNavigatePoint}
        />
      )}
    </aside>
  );
}

function DrawerTabButton({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={onClick}
      style={{
        height: 40,
        padding: '0 2px',
        border: 'none',
        borderBottom: active
          ? '2px solid var(--color-ink)'
          : '2px solid transparent',
        background: 'transparent',
        color: active ? 'var(--color-ink)' : 'var(--color-muted)',
        fontWeight: active ? 600 : 400,
        cursor: 'pointer',
      }}
    >
      {children}
    </button>
  );
}

function LinkPill({
  direction,
  peerTitle,
  onJump,
  onDelete,
}: {
  direction: '前置' | '下游';
  peerTitle: string;
  onJump: () => void;
  onDelete: () => void;
}) {
  return (
    <span
      className="tf-badge"
      style={{
        height: 26,
        padding: '0 6px 0 8px',
        background: 'var(--color-surface)',
        maxWidth: '100%',
      }}
    >
      <span
        style={{
          fontSize: 'var(--text-caption)',
          color: 'var(--color-muted)',
          flexShrink: 0,
        }}
      >
        {direction}
      </span>
      <button
        type="button"
        onClick={onJump}
        className="tf-clamp-1"
        style={{
          border: 'none',
          background: 'transparent',
          padding: 0,
          cursor: 'pointer',
          color: 'var(--color-ink)',
          fontWeight: 500,
          fontSize: 'var(--text-caption)',
          maxWidth: 180,
          textAlign: 'left',
        }}
        title={`跳转到 ${peerTitle}`}
      >
        {peerTitle}
      </button>
      <button
        type="button"
        onClick={onDelete}
        aria-label={`移除与 ${peerTitle} 的关联`}
        title="移除关联"
        style={{
          border: 'none',
          background: 'transparent',
          padding: 0,
          cursor: 'pointer',
          display: 'inline-flex',
          alignItems: 'center',
          color: 'var(--color-muted)',
          flexShrink: 0,
        }}
      >
        <X size={12} />
      </button>
    </span>
  );
}

function RunTelemetry({ run, latest }: { run: Run; latest?: boolean }) {
  const { inputTokens, outputTokens, cachedInputTokens, ttftMs, durationMs } = run.usage ?? {};
  const rate = cachedInputTokens !== undefined && inputTokens !== undefined &&
    inputTokens > 0 && cachedInputTokens >= 0 && cachedInputTokens <= inputTokens
    ? ((cachedInputTokens / inputTokens) * 100).toFixed(1) + '%'
    : null;
  return (
    <div className="tf-run-telemetry tf-tabular">
      {latest && <strong>最近运行</strong>}
      <span title={rate ? '缓存命中率 = 缓存输入 Token / 总输入 Token' : '仅当缓存读取量是输入量的一部分时计算命中率'}>
        {rate ? '缓存命中' : '缓存读取'} <b>{cachedInputTokens?.toLocaleString() ?? '—'}</b> Token{rate && ` (${rate})`}
      </span>
      <span title="首个 Token 延迟">TTFT <b>{formatDuration(ttftMs)}</b></span>
      <span>耗时 <b>{formatDuration(durationMs)}</b></span>
      {(inputTokens !== undefined || outputTokens !== undefined) && (
        <span>in {inputTokens?.toLocaleString() ?? '—'} / out {outputTokens?.toLocaleString() ?? '—'}</span>
      )}
    </div>
  );
}

function SessionPanel({
  point, runs, liveRunIds, liveEventTick, crossReads, pointsById, onNavigatePoint,
}: Pick<PointDrawerProps, 'point' | 'runs' | 'liveRunIds' | 'liveEventTick' | 'crossReads' | 'onNavigatePoint'> & {
  pointsById: Map<string, Point>;
}) {
  const [selectedRunId, setSelectedRunId] = useState('');
  const run = selectedRunId ? runs.find(r => r.id === selectedRunId) : runs[0];
  const [level, setLevel] = useState<'index' | 'slice'>('index');
  const [searchQuery, setSearchQuery] = useState('');
  const [query, setQuery] = useState('');
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [follow, setFollow] = useState(true);
  const viewport = useRef<HTMLDivElement>(null);
  const live = !!run && liveRunIds.includes(run.id);

  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(searchQuery.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [searchQuery]);

  useEffect(() => {
    setFollow(true);
    setCopiedCmd(false);
    if (viewport.current) viewport.current.scrollTop = 0;
  }, [run?.id]);

  // Separate outgoing reads (this point read another) and incoming reads (another read this point)
  const { outgoingCrossReads, incomingCrossReads } = useMemo(() => {
    const outMap = new Map<string, CrossReadRecord>();
    const inMap = new Map<string, CrossReadRecord>();

    for (const cr of crossReads) {
      if (cr.callerPointId === point.id && cr.targetPointId !== point.id) {
        const prev = outMap.get(cr.targetPointId);
        if (!prev || cr.createdAt > prev.createdAt) {
          outMap.set(cr.targetPointId, cr);
        }
      } else if (cr.targetPointId === point.id && cr.callerPointId !== point.id) {
        const prev = inMap.get(cr.callerPointId);
        if (!prev || cr.createdAt > prev.createdAt) {
          inMap.set(cr.callerPointId, cr);
        }
      }
    }
    return {
      outgoingCrossReads: [...outMap.values()],
      incomingCrossReads: [...inMap.values()],
    };
  }, [crossReads, point.id]);

  const effectiveNativeSessionId =
    run ? run.nativeSessionId : point.nativeSessionId;
  const effectiveHarness = run?.harness ?? point.harness;
  const resumeCliCmd = effectiveNativeSessionId
    ? effectiveHarness === 'codex'
      ? `codex exec resume ${effectiveNativeSessionId}`
      : `agy -r ${effectiveNativeSessionId}`
    : null;

  const handleCopyCmd = async () => {
    if (!resumeCliCmd) return;
    try {
      await navigator.clipboard.writeText(resumeCliCmd);
      setCopiedCmd(true);
      window.setTimeout(() => setCopiedCmd(false), 1800);
    } catch {
      // Clipboard API unavailable
    }
  };

  return (
    <div
      className="tf-session"
      ref={viewport}
      onScroll={({ currentTarget: el }) => setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < 48)}
    >
      <div className="tf-session-heading">
        {/* Run History Switcher */}
        {runs.length > 0 && (
          <select
            className="tf-select tf-mono"
            style={{
              width: 196,
              height: 28,
              fontSize: 'var(--text-caption)',
            }}
            value={selectedRunId}
            onChange={(e) => setSelectedRunId(e.target.value)}
            aria-label="选择运行记录"
          >
            <option value="">最新运行 ({runs.length} 次记录)</option>
            {runs.map((r, idx) => (
              <option key={r.id} value={r.id}>
                #{runs.length - idx} · {getHarnessShortName(r.harness)} ·{' '}
                {r.status}
                {r.usage?.durationMs !== undefined
                  ? ` (${formatDuration(r.usage.durationMs)})`
                  : ''}
              </option>
            ))}
          </select>
        )}
        {run && <RunTelemetry run={run} />}
      </div>
      <details className="tf-session-card">
        <summary>
          L0 · 当前结论 <span className="tf-mono">v{point.version}</span>
          {point.lockedByHuman && <Lock size={11} aria-label="已锁定" />}
          <span className="tf-clamp-1">
            {point.conclusion ? markdownPreview(point.conclusion.summary) : '暂无已提交的结论'}
          </span>
        </summary>
        {point.conclusion && (
          <div className="tf-session-conclusion">
            <MarkdownView text={point.conclusion.summary} />
            {point.conclusion.highlights.length > 0 && (
              <ul>{point.conclusion.highlights.map((h, i) => <li key={i}>{h}</li>)}</ul>
            )}
            {point.conclusion.artifacts.map((a, i) => (
              <span key={i} className="tf-badge tf-mono">{a}</span>
            ))}
          </div>
        )}
      </details>
      {/* Cross-Session Read Jump Pills */}
      {(outgoingCrossReads.length > 0 || incomingCrossReads.length > 0) && (
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
          <span
            style={{
              fontSize: 'var(--text-caption)',
              color: 'var(--color-muted)',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
            }}
          >
            <BookOpen size={12} />
            <span>跨 Session 互读：</span>
          </span>
          {outgoingCrossReads.map((cr) => {
            const target = pointsById.get(cr.targetPointId);
            const targetTitle = cr.targetTitle || target?.title || cr.targetPointId;
            const lvlTag =
              cr.level === 'card'
                ? 'L0'
                : cr.level === 'index'
                  ? 'L1'
                  : 'L2';
            return (
              <button
                key={`out-${cr.id}`}
                type="button"
                className="tf-badge tf-badge-xread"
                style={{ cursor: 'pointer', maxWidth: '100%' }}
                onClick={() =>
                  onNavigatePoint(cr.targetPointId, 'session', true)
                }
                title={`点击跳转到 ${targetTitle} 的 Session`}
              >
                <span>{target ? getHarnessShortName(target.harness) : '读'}</span>
                <span className="tf-clamp-1" style={{ maxWidth: 240 }}>
                  {targetTitle}
                </span>
                <span className="tf-mono">{lvlTag}</span>
                <ArrowRight size={11} />
              </button>
            );
          })}
          {incomingCrossReads.map((cr) => {
            const callerTitle =
              pointsById.get(cr.callerPointId)?.title || cr.callerPointId;
            return (
              <button
                key={`in-${cr.id}`}
                type="button"
                className="tf-badge"
                style={{ cursor: 'pointer' }}
                onClick={() =>
                  onNavigatePoint(cr.callerPointId, 'session', true)
                }
                title={`被 ${callerTitle} 跨 Session 读取，点击跳转`}
              >
                <span>被读</span>
                <span className="tf-clamp-1" style={{ maxWidth: 160 }}>
                  {callerTitle}
                </span>
                <ArrowRight size={11} />
              </button>
            );
          })}
        </div>
      )}

      {/* Native CLI Resume Command Copy Bar */}
      {resumeCliCmd && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            padding: '5px 8px',
            borderRadius: 'var(--radius-tight)',
            border: '1px solid var(--color-border)',
            background: 'var(--color-surface)',
          }}
        >
          <div
            className="tf-mono tf-clamp-1"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              fontSize: 'var(--text-caption)',
              color: 'var(--color-body)',
              minWidth: 0,
            }}
            title={resumeCliCmd}
          >
            <Terminal size={12} style={{ flexShrink: 0, color: 'var(--color-muted)' }} />
            <span className="tf-clamp-1">{resumeCliCmd}</span>
          </div>
          <button
            type="button"
            className="tf-btn tf-btn-sm tf-btn-ghost"
            style={{ height: 22, padding: '0 6px', flexShrink: 0 }}
            onClick={() => void handleCopyCmd()}
          >
            {copiedCmd ? <Check size={12} /> : <Copy size={12} />}
            <span>{copiedCmd ? '已复制' : '复制'}</span>
          </button>
        </div>
      )}

      <div className="tf-timeline-tools">
        <div className="tf-segmented" role="group" aria-label="时间线范围">
          {(['index', 'slice'] as const).map(mode => (
            <button
              key={mode}
              type="button"
              className="tf-segmented-item"
              data-active={level === mode}
              aria-pressed={level === mode}
              onClick={() => setLevel(mode)}
            >
              {mode === 'index' ? '仅关键步骤' : '全部轨迹'}
            </button>
          ))}
        </div>
        <label className="tf-timeline-search">
          <Search size={13} aria-hidden="true" />
          <input
            type="search"
            className="tf-input"
            placeholder="搜索文字、工具或路径"
            value={searchQuery}
            onChange={e => setSearchQuery(e.target.value)}
            aria-label="搜索 Session 事件"
          />
        </label>
        <button type="button" className="tf-icon-btn" onClick={() => setRefresh(n => n + 1)} aria-label="刷新轨迹">
          <RefreshCw size={13} />
        </button>
        {live && !query && !follow && (
          <button type="button" className="tf-btn tf-btn-sm" onClick={() => setFollow(true)}>
            <ArrowDown size={11} />跟随最新
          </button>
        )}
      </div>
      <SessionTimeline
        key={JSON.stringify([run?.id, level, query])}
        pointId={point.id}
        runId={run?.id}
        level={level}
        query={query}
        refresh={refresh + (run?.id === runs[0]?.id ? liveEventTick : 0)}
        viewport={viewport}
        follow={live && follow && !query}
        pointsById={pointsById}
        onNavigatePoint={onNavigatePoint}
      />
    </div>
  );
}

const EVENT_KIND_LABEL: Record<SessionEvent['kind'], string> = {
  system: '系统',
  user: '指令',
  thinking: '思考',
  message: '回复',
  tool_call: '调用工具',
  tool_result: '工具结果',
  cross_read: '跨读',
  graph_op: '图谱操作',
  error: '错误',
  usage: '用量',
};

function SessionTimeline({
  pointId, runId, level, query, refresh, viewport, follow, pointsById, onNavigatePoint,
}: {
  pointId: string;
  runId?: string;
  level: 'index' | 'slice';
  query: string;
  refresh: number;
  viewport: React.RefObject<HTMLDivElement | null>;
  follow: boolean;
  pointsById: Map<string, Point>;
  onNavigatePoint: PointDrawerProps['onNavigatePoint'];
}) {
  const [view, setView] = useState<SessionView | null>(null);
  const [pageStart, setPageStart] = useState({ from: 0 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const { from } = pageStart;
    setLoading(true);
    setError(null);
    void fetchPointSession(pointId, {
      level, runId, query, from, limit: SESSION_PAGE_LIMIT, maxChars: 32000,
    }).then(page => {
      if (cancelled) return;
      // Logs are append-only. Refresh the current page without dropping earlier pages.
      setView(prev => from && prev
        ? { ...page, events: [...prev.events.slice(0, from), ...page.events] }
        : page);
    }).catch(err => {
      if (!cancelled) setError(getErrorMessage(err));
    }).finally(() => {
      if (!cancelled) setLoading(false);
    });
    return () => { cancelled = true; };
  }, [pointId, runId, level, query, pageStart, refresh]);

  const count = view?.events.length ?? 0;
  useEffect(() => {
    if (follow && viewport.current) viewport.current.scrollTop = viewport.current.scrollHeight;
  }, [count, follow, viewport]);

  return (
    <div className="tf-timeline" aria-busy={loading}>
      {error && <div role="alert">读取时间线失败：{error}</div>}
      {!view && loading && <span role="status">正在加载时间线…</span>}
      {view && !count && !error && (query ? `未找到匹配「${query}」的事件。` : '暂无运行事件。')}
      {view && count > 0 && (
        <>
          <div className="tf-tabular">已展示 {count} / {view.totalEvents} 条事件</div>
          {view.events.map(event => (
            <SessionEventRow
              key={event.index}
              event={event}
              pointId={pointId}
              runId={view.runId}
              targetPointTitle={event.targetPointId ? pointsById.get(event.targetPointId)?.title : undefined}
              onJumpTarget={id => onNavigatePoint(id, 'session', true)}
            />
          ))}
          {count < view.totalEvents && (
            <button
              type="button"
              className="tf-btn"
              disabled={loading}
              onClick={() => setPageStart({ from: count })}
            >
              {loading && <Loader2 size={14} className="animate-spin" />}
              加载更多（剩余 {view.totalEvents - count} 条）
            </button>
          )}
        </>
      )}
    </div>
  );
}

function SessionEventRow({
  event, pointId, runId, targetPointTitle, onJumpTarget,
}: {
  event: SessionEvent;
  pointId: string;
  runId: string | null;
  targetPointTitle?: string;
  onJumpTarget: (pointId: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [showRaw, setShowRaw] = useState(false);
  const [detail, setDetail] = useState<SessionEvent | null>(null);
  const [rawRequested, setRawRequested] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const current = detail ?? event;
  const isError = event.kind === 'error' || event.status === 'error';
  const isCrossRead = event.kind === 'cross_read' || Boolean(event.targetPointId);
  const preview = event.text.slice(0, 220);
  const title = event.title || event.toolName;

  const loadDetail = async (includeRaw: boolean) => {
    if (loading) return;
    setLoading(true);
    setError(null);
    try {
      const page = await fetchPointSession(pointId, {
        level: 'slice', runId: runId ?? undefined, eventIndex: event.index, includeRaw,
      });
      const full = page.events[0];
      if (page.runId !== runId || full?.index !== event.index || full.truncated) {
        throw new Error('未能读取该事件的完整内容');
      }
      setDetail(full);
      setRawRequested(includeRaw);
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  const toggle = () => {
    setExpanded(!expanded);
    if (expanded) {
      setShowRaw(false);
      setError(null);
    } else if (current.truncated) {
      void loadDetail(false);
    }
  };

  return (
    <div className="tf-event" data-tone={isError ? 'error' : isCrossRead ? 'cross-read' : undefined}>
      <button type="button" className="tf-event-row" aria-expanded={expanded} onClick={toggle}>
        {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        <span className="tf-mono">#{event.index}</span>
        <span className={`tf-badge ${isError ? 'tf-badge-failed' : isCrossRead ? 'tf-badge-xread' : ''}`}>
          {EVENT_KIND_LABEL[event.kind]}
        </span>
        <span className="tf-clamp-1">
          <strong>{title}</strong>
          {!expanded && preview && preview !== title && (
            <> {event.kind === 'message' ? markdownPreview(preview) : preview}</>
          )}
        </span>
        <time dateTime={event.timestamp}>{formatRelativeTime(event.timestamp)}</time>
      </button>
      {expanded && (
        <div className="tf-event-body">
          <div className="tf-event-actions">
            {event.targetPointId && (
              <button
                type="button"
                className="tf-badge tf-badge-xread tf-clamp-1"
                onClick={() => onJumpTarget(event.targetPointId!)}
              >
                <BookOpen size={11} /> 跳转到 {targetPointTitle ?? event.targetPointId} <ArrowRight size={11} />
              </button>
            )}
            <button
              type="button"
              className="tf-btn tf-btn-sm"
              aria-pressed={showRaw}
              disabled={loading}
              onClick={() => {
                setShowRaw(!showRaw);
                setError(null);
                if (!showRaw && current.raw === undefined && !rawRequested) void loadDetail(true);
              }}
            >
              {showRaw ? '返回正文' : '原始 JSON'}
            </button>
          </div>
          {loading && <span role="status">正在读取完整事件…</span>}
          {error && (
            <div role="alert">
              {error} <button type="button" className="tf-btn tf-btn-sm" onClick={() => void loadDetail(showRaw)}>重试</button>
            </div>
          )}
          {showRaw ? (
            current.raw !== undefined
              ? <pre>{JSON.stringify(current.raw, null, 2)}</pre>
              : rawRequested && '此事件没有原始 JSON。'
          ) : event.kind === 'message' && !isError ? (
            <MarkdownView text={current.text} />
          ) : (
            <pre>{current.text}</pre>
          )}
        </div>
      )}
    </div>
  );
}

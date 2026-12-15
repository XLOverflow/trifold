import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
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
  CornerDownRight,
  FolderInput,
  GitFork,
  Loader2,
  Lock,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Search,
  Square,
  Terminal,
  Trash2,
  Unlock,
  X,
} from 'lucide-react';
import { HARNESSES } from '../../../shared/types.ts';
import type {
  CrossReadRecord,
  Edge,
  Goal,
  GoalGraphSnapshot,
  HarnessKind,
  HarnessStatus,
  Point,
  PointConclusion,
  PointContextPlan,
  ReasoningEffort,
  Run,
  SessionEvent,
  SessionEventKind,
  SessionView,
  Task,
} from '../../../shared/types.ts';
import {
  fetchGoalGraph,
  fetchPointContext,
  fetchPointSession,
  formatDuration,
  formatRelativeTime,
  getErrorMessage,
} from '../lib/api.ts';
import { COST_NOTE, formatCost } from './ListView.tsx';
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
  goals: Goal[];
  tasks: Task[];
  allPoints: Point[];
  edges: Edge[];
  runsByPoint: GoalGraphSnapshot['runsByPoint'];
  crossReads: CrossReadRecord[];
  liveRunIds: string[];
  harnesses: HarnessStatus[];
  defaultEffort?: ReasoningEffort;
  initialTab: 'overview' | 'session';
  liveEventTick: number;
  liveText: string;
  jumpBackPoint: { id: string; title: string } | null;
  onJumpBack: () => void;
  onNavigatePoint: (
    pointId: string,
    tab?: 'overview' | 'session',
    recordBack?: boolean,
  ) => void;
  onClose: () => void;
  onMovePoint: (pointId: string, goal: Goal, task?: Task) => Promise<void>;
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
  ) => Promise<boolean>;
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
  onContinuePoint: (point: Point) => void;
  onForkPoint: (pointId: string) => Promise<void>;
  onCreateEdge: (body: {
    fromPointId: string;
    toPointId: string;
  }) => Promise<void>;
  onDeleteEdge: (edgeId: string) => Promise<void>;
}

const SESSION_PAGE_LIMIT = 200;
const REPLY_PREVIEW_CHARS = 4000;
const REPLY_KINDS: SessionEventKind[] = ['user', 'message'];
type TimelineScope = 'replies' | 'index' | 'slice';
const TIMELINE_SCOPES: ReadonlyArray<{ id: TimelineScope; label: string }> = [
  { id: 'replies', label: '只看回复' },
  { id: 'index', label: '关键步骤' },
  { id: 'slice', label: '全部轨迹' },
];
const SESSION_STRATEGY_LABEL: Record<PointContextPlan['sessionStrategy'], string> = {
  fork_upstream: '分叉继承',
  append_upstream: '同线程续接',
  resume_self: '续跑本点',
  fresh: '洁净新会话',
};

function runStrategyLabel(run: Run) {
  if (run.sessionStrategy) return SESSION_STRATEGY_LABEL[run.sessionStrategy];
  return run.mode === 'fresh' ? SESSION_STRATEGY_LABEL.fresh : '会话继承/续跑';
}

export function PointDrawer({
  point,
  goals,
  tasks,
  allPoints,
  edges,
  runsByPoint,
  crossReads,
  liveRunIds,
  harnesses,
  defaultEffort = 'high',
  initialTab,
  liveEventTick,
  liveText,
  jumpBackPoint,
  onJumpBack,
  onNavigatePoint,
  onClose,
  onMovePoint,
  onUpdatePoint,
  onDeletePoint,
  onAnswerPoint,
  onRunPoint,
  onStopPoint,
  onContinuePoint,
  onForkPoint,
  onCreateEdge,
  onDeleteEdge,
}: PointDrawerProps) {
  const [tab, setTab] = useState<'overview' | 'session'>(initialTab);
  const [timelineScope, setTimelineScope] = useState<TimelineScope>('index');

  // Sync tab when caller explicitly switches point with a target tab
  useEffect(() => {
    setTab(initialTab);
  }, [point.id, initialTab]);

  const live = isPointLive(point, liveRunIds);
  const moveBlocked = live || point.status === 'running' || !!point.activeRunId;
  const task = tasks.find((t) => t.id === point.taskId);
  const statusMeta = getStatusPresentation(point.status, live);
  const runs = runsByPoint[point.id] ?? [];
  const latestRun = runs[0];

  const spawnParent = useMemo(
    () => point.spawnedByRunId
      ? allPoints.find((p) => runsByPoint[p.id]?.some((run) => run.id === point.spawnedByRunId))
      : undefined,
    [point.spawnedByRunId, allPoints, runsByPoint],
  );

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
  const [nextMode, setNextMode] = useState<PointContextPlan['requestedMode'] | null>(null);
  const runContextMode = nextMode === 'resume' && !point.nativeSessionId ? 'auto' : nextMode ?? 'auto';
  const [preview, setPreview] = useState<PointContextPlan | null>(null);
  const contextPlan = preview?.pointId === point.id && preview.requestedMode === runContextMode &&
    preview.harness === point.harness ? preview : null;
  const showHistory = !!latestRun && nextMode === null;
  const pendingRerun = point.status === 'stale' || point.status === 'failed' || point.status === 'pending';
  const [showCompiledPrompt, setShowCompiledPrompt] = useState(false);
  const [promptSource, setPromptSource] = useState<'next' | 'last' | null>(null);
  const promptViewSource = promptSource ?? (showHistory ? 'last' : 'next');

  useLayoutEffect(() => {
    setNextMode(null);
    setShowCompiledPrompt(false);
    setPromptSource(null);
  }, [point.id, latestRun?.id]);

  useEffect(() => {
    const controller = new AbortController();
    void fetchPointContext(point.id, {
      mode: runContextMode,
      harness: point.harness,
      signal: controller.signal,
    })
      .then((plan) => {
        if (!controller.signal.aborted) setPreview(plan);
      })
      .catch(() => {
        if (!controller.signal.aborted) setPreview(null);
      });
    return () => {
      controller.abort();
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

  // Upstream / downstream link picker
  const [linkDirection, setLinkDirection] = useState<'upstream' | 'downstream'>('upstream');
  const [selectedPeerId, setSelectedPeerId] = useState('');
  const [addingEdge, setAddingEdge] = useState(false);
  useEffect(() => {
    setLinkDirection('upstream');
    setSelectedPeerId('');
  }, [point.id]);

  // Header action states
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [headerPanel, setHeaderPanel] = useState<'move' | 'delete' | null>(null);
  useEffect(() => {
    setHeaderPanel(null);
  }, [point.id, moveBlocked]);

  const upstreamEdges = useMemo(
    () => edges.filter((e) => e.toPointId === point.id),
    [edges, point.id],
  );
  const downstreamEdges = useMemo(
    () => edges.filter((e) => e.fromPointId === point.id),
    [edges, point.id],
  );
  const { availableUpstreamPoints, availableDownstreamPoints } = useMemo(() => {
    const parents = new Map<string, string[]>();
    const children = new Map<string, string[]>();
    for (const edge of edges) {
      const pList = parents.get(edge.toPointId);
      if (pList) pList.push(edge.fromPointId);
      else parents.set(edge.toPointId, [edge.fromPointId]);
      const cList = children.get(edge.fromPointId);
      if (cList) cList.push(edge.toPointId);
      else children.set(edge.fromPointId, [edge.toPointId]);
    }
    const walk = (adj: Map<string, string[]>) => {
      const seen = new Set<string>([point.id]);
      const queue = [point.id];
      for (let i = 0; i < queue.length; i++) {
        for (const next of adj.get(queue[i]) ?? []) {
          if (seen.has(next)) continue;
          seen.add(next);
          queue.push(next);
        }
      }
      return seen;
    };
    const descendants = walk(children);
    const ancestors = walk(parents);
    const directUpstream = new Set(upstreamEdges.map((e) => e.fromPointId));
    const directDownstream = new Set(downstreamEdges.map((e) => e.toPointId));
    return {
      availableUpstreamPoints: allPoints.filter(
        (p) => !descendants.has(p.id) && !directUpstream.has(p.id),
      ),
      availableDownstreamPoints: allPoints.filter(
        (p) => !ancestors.has(p.id) && !directDownstream.has(p.id),
      ),
    };
  }, [allPoints, edges, upstreamEdges, downstreamEdges, point.id]);
  const linkCandidates =
    linkDirection === 'upstream' ? availableUpstreamPoints : availableDownstreamPoints;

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

  const handleAddEdge = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedPeerId || addingEdge) return;
    setAddingEdge(true);
    try {
      await onCreateEdge(
        linkDirection === 'upstream'
          ? { fromPointId: selectedPeerId, toPointId: point.id }
          : { fromPointId: point.id, toPointId: selectedPeerId },
      );
      setSelectedPeerId('');
    } finally {
      setAddingEdge(false);
    }
  };

  const handleSubmitAnswer = async (rerunPoint: boolean) => {
    const text = answerDraft.trim();
    if (!text || answeringMode !== null) return;
    setAnsweringMode(rerunPoint ? 'rerun' : 'save');
    try {
      const submitted = await onAnswerPoint(point.id, {
        answer: text,
        rerunPoint,
      });
      if (submitted) setAnswerDraft('');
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
            style={{ height: 24, padding: '0 6px', maxWidth: '100%' }}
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
            className="tf-btn tf-btn-sm tf-btn-ghost"
            disabled={moveBlocked || actionBusy !== null}
            aria-expanded={headerPanel === 'move'}
            title={moveBlocked ? '运行中无法移动' : '移动到其他目标或任务'}
            onClick={() => setHeaderPanel(headerPanel === 'move' ? null : 'move')}
          >
            <FolderInput size={14} />
            移动
          </button>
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
        <div className="tf-point-actions">
          <select
            className="tf-select tf-mono"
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
            {HARNESSES.map((kind) => (
              <option key={kind} value={kind}>{getHarnessDisplayName(kind)}</option>
            ))}
          </select>

          <select
            className="tf-select tf-mono tf-point-model"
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
              默认 ({harnessInfo?.defaultEffort ?? defaultEffort}
              {harnessInfo?.defaultModel ? ` · ${harnessInfo.modelLabels?.[harnessInfo.defaultModel] ?? harnessInfo.defaultModel}` : ''})
            </option>
            {modelOptions.map((m) => (
              <option key={m} value={m}>
                {harnessInfo?.modelLabels?.[m] ?? m}
              </option>
            ))}
            {point.model && !modelOptions.includes(point.model) && (
              <option value={point.model}>{point.model}</option>
            )}
          </select>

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
              <select
                className="tf-select"
                aria-label="下次运行模式"
                title="仅影响下次手动运行"
                value={runContextMode}
                disabled={actionBusy !== null}
                onChange={(e) => {
                  setNextMode(e.target.value as PointContextPlan['requestedMode']);
                  setPromptSource('next');
                }}
              >
                <option value="auto">自动</option>
                <option value="fresh">洁净新建</option>
                <option value="resume" disabled={!point.nativeSessionId}>续跑本点</option>
              </select>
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
                title={contextPlan?.strategySummary}
              >
                {actionBusy === 'run' ? (
                  <Loader2 size={12} className="animate-spin" />
                ) : (
                  <Play size={12} />
                )}
                <span>{latestRun ? '重跑' : '运行'}</span>
              </button>
            </>
          )}

          <button
            type="button"
            className="tf-btn tf-btn-sm"
            disabled={actionBusy !== null}
            onClick={() => onContinuePoint(point)}
            title="在此节点后续接新探索点"
            aria-label="续接新探索点"
          >
            <CornerDownRight size={12} />
            <span>续接</span>
          </button>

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

          <button
            type="button"
            className="tf-icon-btn"
            disabled={live || actionBusy !== null}
            aria-expanded={headerPanel === 'delete'}
            onClick={() => setHeaderPanel(headerPanel === 'delete' ? null : 'delete')}
            aria-label="删除探索点"
            title={live ? '运行中无法删除' : '删除探索点'}
          >
            <Trash2 size={14} />
          </button>
        </div>
      </div>

      {headerPanel === 'delete' && !live && (
        <div className="tf-point-panel tf-point-panel-row" role="group" aria-label="确认删除探索点">
          <span className="tf-clamp-1" title={point.title}>
            确定删除探索点「{point.title}」？此操作不可恢复。
          </span>
          <button
            type="button"
            className="tf-btn tf-btn-sm tf-btn-ghost"
            disabled={actionBusy !== null}
            onClick={() => setHeaderPanel(null)}
          >
            取消
          </button>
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
            确认删除
          </button>
        </div>
      )}

      {headerPanel === 'move' && !moveBlocked && (
        <MovePointBar
          point={point}
          goals={goals}
          tasks={tasks}
          edgeCount={upstreamEdges.length + downstreamEdges.length}
          busy={actionBusy !== null}
          onCancel={() => setHeaderPanel(null)}
          onConfirm={async (goal, task) => {
            setActionBusy('move');
            try {
              await onMovePoint(point.id, goal, task);
              setHeaderPanel(null);
            } finally {
              setActionBusy(null);
            }
          }}
        />
      )}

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
        </div>
      )}

      {point.status === 'failed' && (() => {
        const interrupted = latestRun?.status === 'interrupted';
        const canResumeInterrupted = interrupted && Boolean(point.nativeSessionId);
        return (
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
                style={{
                  fontSize: 'var(--text-caption)',
                  color: 'var(--color-danger)',
                  lineHeight: 1.45,
                  wordBreak: 'break-word',
                }}
              >
                {interrupted ? (
                  <>
                    <strong>上次执行被意外中断（如服务重启）：</strong>
                    {canResumeInterrupted
                      ? '中断前的上下文与文件进度已保留，点「从断点续跑」可接着继续，无需重做。'
                      : '中断时尚未生成原生会话，可直接重新运行。'}
                  </>
                ) : (
                  <span className="tf-mono">
                    {latestRun?.error || '上次运行失败，请切换到 Session 透视查看详细错误。'}
                  </span>
                )}
              </div>
            </div>
            {canResumeInterrupted && !live && (
              <button
                type="button"
                className="tf-btn tf-btn-sm tf-btn-primary"
                style={{ flexShrink: 0 }}
                disabled={actionBusy !== null}
                onClick={async () => {
                  setActionBusy('run');
                  try {
                    await onRunPoint(point.id, { mode: 'resume' });
                  } finally {
                    setActionBusy(null);
                  }
                }}
              >
                {actionBusy === 'run' ? (
                  <Loader2 size={12} className="animate-spin" />
                ) : (
                  <Play size={12} />
                )}
                <span>从断点续跑</span>
              </button>
            )}
          </div>
        );
      })()}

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
          {point.spawnedByRunId && (
            <div className="tf-spawn-lineage">
              <GitFork size={13} aria-hidden="true" />
              {spawnParent ? (
                <>
                  由节点
                  <button
                    type="button"
                    className="tf-btn tf-btn-sm tf-btn-ghost"
                    title={spawnParent.title}
                    onClick={() => onNavigatePoint(spawnParent.id, 'overview', true)}
                  >
                    <span className="tf-clamp-1">{spawnParent.title}</span>
                  </button>
                  自动派生
                </>
              ) : '由 Agent 运行自动派生'}
            </div>
          )}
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

          {(showHistory || contextPlan) && (
            <section
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: 10,
                paddingTop: 14,
                borderTop: '1px solid var(--color-border)',
              }}
            >
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                <span style={{ fontWeight: 600, fontSize: 'var(--text-caption)', color: 'var(--color-body)' }}>
                  上下文构成
                </span>
                {showHistory && (
                  <span className="tf-badge">当前策略：{runStrategyLabel(latestRun)}</span>
                )}
                {contextPlan && (!showHistory || pendingRerun) && (
                  <span className="tf-badge" title={contextPlan.strategySummary}>
                    下次运行策略：{SESSION_STRATEGY_LABEL[contextPlan.sessionStrategy]}
                  </span>
                )}
              </div>

              {showHistory && !pendingRerun && contextPlan && (contextPlan.upstreams.length > 0 || contextPlan.hasSelfSyncDelta) && (
                <div className="tf-context-reason">下次运行预览</div>
              )}

              {contextPlan && (contextPlan.hasSelfSyncDelta || contextPlan.upstreams.some((up) => up.hasSyncDelta)) && (
                <div>
                  <span className="tf-badge tf-badge-xread">下次将注入人工修订增量（Sync Delta）</span>
                  {contextPlan.hasSelfSyncDelta && <span className="tf-context-reason"> · 本点</span>}
                </div>
              )}

              {contextPlan && contextPlan.upstreams.length > 0 && (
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
                    {latestRun && contextPlan && (
                      <div style={{ display: 'flex', gap: 6 }}>
                        <button
                          type="button"
                          className="tf-btn tf-btn-sm"
                          style={{
                            height: 24,
                            background:
                              promptViewSource === 'next' ? 'var(--color-surface-soft)' : 'transparent',
                          }}
                          onClick={() => setPromptSource('next')}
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
                          onClick={() => setPromptSource('last')}
                        >
                          上次运行实际输入
                        </button>
                      </div>
                    )}
                    <pre
                      className="tf-md-pre tf-mono"
                      style={{ maxHeight: 240, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}
                    >
                      {(promptViewSource === 'last' || !contextPlan) && latestRun
                        ? latestRun.compiledPrompt
                        : contextPlan?.compiledPrompt}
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

            {(availableUpstreamPoints.length > 0 || availableDownstreamPoints.length > 0) && (
              <form
                onSubmit={handleAddEdge}
                style={{ display: 'flex', alignItems: 'center', gap: 6 }}
              >
                <select
                  className="tf-select"
                  style={{ width: 72, flexShrink: 0, height: 30, fontSize: 'var(--text-caption)', padding: '0 6px' }}
                  value={linkDirection}
                  onChange={(e) => {
                    setLinkDirection(e.target.value as 'upstream' | 'downstream');
                    setSelectedPeerId('');
                  }}
                  aria-label="关联方向"
                >
                  <option value="upstream">前置</option>
                  <option value="downstream">下游</option>
                </select>
                <select
                  className="tf-select"
                  style={{ flex: 1, minWidth: 0, height: 30, fontSize: 'var(--text-caption)' }}
                  value={selectedPeerId}
                  onChange={(e) => setSelectedPeerId(e.target.value)}
                  disabled={linkCandidates.length === 0}
                  aria-label={linkDirection === 'upstream' ? '选择前置探索点' : '选择下游探索点'}
                >
                  <option value="">
                    {linkCandidates.length === 0
                      ? (linkDirection === 'upstream' ? '无可添加的前置点' : '无可添加的下游点')
                      : (linkDirection === 'upstream' ? '选择前置探索点…' : '选择下游探索点…')}
                  </option>
                  {linkCandidates.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.title}
                    </option>
                  ))}
                </select>
                <button
                  type="submit"
                  className="tf-btn tf-btn-sm"
                  disabled={!selectedPeerId || addingEdge}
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
          liveText={liveText}
          crossReads={crossReads}
          pointsById={pointsById}
          scope={timelineScope}
          onScopeChange={setTimelineScope}
          onNavigatePoint={onNavigatePoint}
        />
      )}
    </aside>
  );
}

function MovePointBar({
  point, goals, tasks, edgeCount, busy, onCancel, onConfirm,
}: Pick<PointDrawerProps, 'point' | 'goals' | 'tasks'> & {
  edgeCount: number;
  busy: boolean;
  onCancel: () => void;
  onConfirm: (goal: Goal, task?: Task) => Promise<void>;
}) {
  const [goalId, setGoalId] = useState(point.goalId);
  const [taskId, setTaskId] = useState(point.taskId);
  const [remoteTasks, setRemoteTasks] = useState<Task[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const crossGoal = goalId !== point.goalId;
  const destinations = goals.filter((g) => !g.archived || g.id === point.goalId);
  const goal = destinations.find((g) => g.id === goalId);
  const options = crossGoal ? remoteTasks : tasks;
  const task = options?.find((t) => t.id === taskId) ?? options?.[0];

  useEffect(() => {
    if (!crossGoal) return;
    let cancelled = false;
    void fetchGoalGraph(goalId).then(
      (graph) => { if (!cancelled) setRemoteTasks(graph.tasks); },
      (err) => { if (!cancelled) setError(`加载任务失败：${getErrorMessage(err)}`); },
    );
    return () => { cancelled = true; };
  }, [goalId, crossGoal]);

  return (
    <div className="tf-point-panel" role="group" aria-label="移动探索点">
      <div className="tf-point-panel-row">
        <select
          className="tf-select"
          aria-label="移入目标"
          value={goalId}
          disabled={busy}
          onChange={(e) => {
            setGoalId(e.target.value);
            setTaskId(point.taskId);
            setRemoteTasks(null);
            setError(null);
          }}
        >
          {destinations.map((g) => (
            <option key={g.id} value={g.id}>{g.title}{g.archived ? '（已归档）' : ''}</option>
          ))}
        </select>
        <select
          className="tf-select"
          aria-label="移入任务"
          value={task?.id ?? ''}
          disabled={busy || !options?.length}
          onChange={(e) => { setTaskId(e.target.value); setError(null); }}
        >
          {!options ? (
            <option value="">{error ? '加载失败' : '加载任务中…'}</option>
          ) : options.length === 0 ? (
            <option value="">主线任务（自动创建）</option>
          ) : options.map((t) => <option key={t.id} value={t.id}>{t.title}</option>)}
        </select>
        <div style={{ display: 'flex', gap: 4, marginLeft: 'auto' }}>
          <button
            type="button"
            className="tf-btn tf-btn-sm tf-btn-primary"
            disabled={busy || !goal || !options || (!crossGoal && task?.id === point.taskId)}
            onClick={async () => {
              if (!goal) return;
              setError(null);
              try {
                await onConfirm(goal, task);
              } catch (err) {
                setError(`移动失败：${getErrorMessage(err)}`);
              }
            }}
          >
            确认移动
          </button>
          <button type="button" className="tf-btn tf-btn-sm tf-btn-ghost" disabled={busy} onClick={onCancel}>
            取消
          </button>
        </div>
      </div>
      {crossGoal && edgeCount > 0 && (
        <div style={{ marginTop: 6, color: 'var(--color-muted)' }}>
          跨目标移动将断开本目标内的 {edgeCount} 条依赖连线
        </div>
      )}
      {error && <div role="alert" style={{ marginTop: 6, color: 'var(--color-danger)' }}>{error}</div>}
    </div>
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

function isErrorEvent(event: SessionEvent) {
  return event.kind === 'error' || event.status === 'error';
}

function RunTelemetry({ run, latest, sessionEvents }: {
  run: Run;
  latest?: boolean;
  sessionEvents?: SessionEvent[];
}) {
  const { inputTokens, outputTokens, cachedInputTokens, ttftMs, durationMs, costUsd } = run.usage ?? {};
  const comparable = cachedInputTokens != null && inputTokens != null &&
    cachedInputTokens >= 0 && cachedInputTokens <= inputTokens;
  const rate = comparable && inputTokens > 0
    ? ((cachedInputTokens / inputTokens) * 100).toFixed(1) + '%'
    : null;
  const { calls, errors } = useMemo(() => {
    let calls = 0, errors = 0;
    for (const event of sessionEvents ?? []) {
      if (event.kind === 'tool_call') calls++;
      if (isErrorEvent(event)) errors++;
    }
    return { calls, errors };
  }, [sessionEvents]);
  return (
    <div className="tf-run-telemetry tf-tabular">
      {latest && <strong>最近运行</strong>}
      <span title={rate ? '缓存命中率 = 缓存输入 Token / 总输入 Token' : '仅当缓存读取量是输入量的一部分时计算命中率'}>
        {rate ? '缓存命中' : '缓存读取'} <b>{cachedInputTokens?.toLocaleString() ?? '—'}</b> Token{rate && ` (${rate})`}
      </span>
      {comparable && (
        <span title="总输入 Token − 缓存命中 Token">
          新增未命中 <b>{(inputTokens - cachedInputTokens).toLocaleString()}</b> Token
        </span>
      )}
      {calls > 0 && (
        <span title="仅统计当前已加载的时间线事件">工具 <b>{calls}</b> 次</span>
      )}
      {errors > 0 && (
        <span title="仅统计当前已加载的时间线事件">报错 <b>{errors}</b> 次</span>
      )}
      <span title="首个 Token 延迟">TTFT <b>{formatDuration(ttftMs)}</b></span>
      <span>耗时 <b>{formatDuration(durationMs)}</b></span>
      {costUsd !== undefined && <span title={COST_NOTE}>费用 <b>{formatCost(costUsd)}</b></span>}
      {(inputTokens !== undefined || outputTokens !== undefined) && (
        <span>in {inputTokens?.toLocaleString() ?? '—'} / out {outputTokens?.toLocaleString() ?? '—'}</span>
      )}
    </div>
  );
}

function SessionPanel({
  point, runs, liveRunIds, liveEventTick, liveText, crossReads, pointsById, scope, onScopeChange, onNavigatePoint,
}: Pick<PointDrawerProps, 'point' | 'liveRunIds' | 'liveEventTick' | 'liveText' | 'crossReads' | 'onNavigatePoint'> & {
  runs: Run[];
  pointsById: Map<string, Point>;
  scope: TimelineScope;
  onScopeChange: (scope: TimelineScope) => void;
}) {
  const [selectedRunId, setSelectedRunId] = useState('');
  const runIndex = selectedRunId ? runs.findIndex(r => r.id === selectedRunId) : 0;
  const run = runs[runIndex];
  const isSelfResume = run && (run.sessionStrategy === 'resume_self' ||
    (run.sessionStrategy == null && run.mode === 'resume'));
  const priorRun = isSelfResume && run.nativeSessionId
    ? runs.find((candidate, index) => index > runIndex && candidate.nativeSessionId === run.nativeSessionId)
    : undefined;
  const resumeLabel = priorRun
    ? `承接自${priorRun.status === 'interrupted' ? '中断运行' : '前序运行'} ${priorRun.id} · 同一会话 ${run.nativeSessionId?.slice(0, 8)}…`
    : undefined;
  const [searchQuery, setSearchQuery] = useState('');
  const [query, setQuery] = useState('');
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [follow, setFollow] = useState(true);
  const viewport = useRef<HTMLDivElement>(null);
  const live = !!run && liveRunIds.includes(run.id);
  const timeline = useSessionTimeline(
    point.id, run?.id, scope, query, refresh + (run?.id === runs[0]?.id ? liveEventTick : 0),
  );

  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(searchQuery.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [searchQuery]);

  useEffect(() => {
    setFollow(true);
    setCopiedCmd(false);
    if (viewport.current) viewport.current.scrollTop = 0;
  }, [run?.id]);

  const showLiveText = live && run.id === runs[0].id && !query && !!liveText;
  useEffect(() => {
    if (showLiveText && follow && viewport.current) viewport.current.scrollTop = viewport.current.scrollHeight;
  }, [liveText, showLiveText, follow]);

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
      ? `codex resume ${effectiveNativeSessionId}`
      : `${effectiveHarness} -r ${effectiveNativeSessionId}`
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
        {run && (
          <RunTelemetry
            run={run}
            sessionEvents={scope === 'replies' ? undefined : timeline.view?.events}
          />
        )}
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
          {TIMELINE_SCOPES.map(item => (
            <button
              key={item.id}
              type="button"
              className="tf-segmented-item"
              data-active={scope === item.id}
              aria-pressed={scope === item.id}
              onClick={() => onScopeChange(item.id)}
            >
              {item.label}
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
      {priorRun && (
        <div
          className="tf-resume-anchor"
          style={{
            display: 'flex', alignItems: 'center', gap: 8, padding: '2px 4px 2px 10px',
            background: 'var(--color-canvas)', borderRadius: 'var(--radius-tight)',
            color: 'var(--color-muted)', fontSize: 'var(--text-caption)',
          }}
        >
          <span className="tf-clamp-1" style={{ flex: 1, minWidth: 0 }} title={resumeLabel}>
            {resumeLabel}
          </span>
          <button
            type="button"
            className="tf-btn tf-btn-sm tf-btn-ghost"
            style={{ flexShrink: 0 }}
            onClick={() => setSelectedRunId(priorRun.id)}
          >
            查看前序轨迹
          </button>
        </div>
      )}
      <SessionTimeline
        timeline={timeline}
        pointId={point.id}
        scope={scope}
        query={query}
        live={live}
        runStatus={run?.status}
        viewport={viewport}
        follow={live && follow && !query}
        pointsById={pointsById}
        onSwitchToIndex={() => onScopeChange('index')}
        onNavigatePoint={onNavigatePoint}
      />
      {showLiveText && (
        <div className="tf-live-text" aria-label="正在输出">{liveText}</div>
      )}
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

function useSessionTimeline(
  pointId: string, runId: string | undefined, scope: TimelineScope, query: string, refresh: number,
) {
  const key = JSON.stringify([pointId, runId, scope, query]);
  const [view, setView] = useState<SessionView | null>(null);
  const [pageStart, setPageStart] = useState({ key, from: 0 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  if (pageStart.key !== key) {
    setPageStart({ key, from: 0 });
    setView(null);
    setLoading(true);
    setError(null);
  }

  useEffect(() => {
    let cancelled = false;
    const { from } = pageStart;
    setLoading(true);
    setError(null);
    const level = scope === 'index' ? 'index' : 'slice';
    const kinds = scope === 'replies' ? REPLY_KINDS : undefined;
    const previewChars = scope === 'replies' ? REPLY_PREVIEW_CHARS : 240;
    void fetchPointSession(pointId, {
      level, kinds, runId, query, from, limit: SESSION_PAGE_LIMIT, previewChars,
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
  }, [pointId, runId, scope, query, pageStart, refresh]);

  return { view, loading, error, loadMore: () => setPageStart({ key, from: view?.events.length ?? 0 }) };
}

async function fetchFullSessionEvent(
  pointId: string, runId: string | null, event: SessionEvent, includeRaw: boolean,
): Promise<SessionEvent> {
  const page = await fetchPointSession(pointId, {
    level: 'slice', runId: runId ?? undefined, eventIndex: event.index, includeRaw,
    maxChars: Math.max(200_000, event.originalLength ?? event.text.length),
  });
  const full = page.events[0];
  if (page.runId !== runId || full?.index !== event.index || full.truncated) {
    throw new Error('未能读取该事件的完整内容');
  }
  return full;
}

function SessionTimeline({
  timeline, pointId, scope, query, live, runStatus, viewport, follow, pointsById, onSwitchToIndex, onNavigatePoint,
}: {
  timeline: ReturnType<typeof useSessionTimeline>;
  pointId: string;
  scope: TimelineScope;
  query: string;
  live: boolean;
  runStatus?: Run['status'];
  viewport: React.RefObject<HTMLDivElement | null>;
  follow: boolean;
  pointsById: Map<string, Point>;
  onSwitchToIndex: () => void;
  onNavigatePoint: PointDrawerProps['onNavigatePoint'];
}) {
  const { view, loading, error, loadMore } = timeline;
  const count = view?.events.length ?? 0;
  const remaining = (view?.totalEvents ?? 0) - count;
  const repliesMode = scope === 'replies';
  const hasUser = repliesMode && (view?.events.some(e => e.kind === 'user') ?? false);
  useEffect(() => {
    if (follow && viewport.current) viewport.current.scrollTop = viewport.current.scrollHeight;
  }, [count, follow, viewport]);

  return (
    <div className="tf-timeline" aria-busy={loading}>
      {error && <div role="alert">读取时间线失败：{error}</div>}
      {!view && loading && <span role="status">正在加载时间线…</span>}
      {view && !count && !error && (
        repliesMode ? (
          <div className="tf-reply-empty">
            <span>
              {query
                ? `未找到匹配「${query}」的回复。`
                : live
                  ? '正在执行中，尚未输出文本回复…'
                  : runStatus === 'failed'
                    ? '本次运行失败，未产生文本回复。'
                    : '本次运行暂无文本回复。'}
            </span>
            {!query && (
              <button type="button" className="tf-btn tf-btn-sm" onClick={onSwitchToIndex}>
                查看关键步骤
              </button>
            )}
          </div>
        ) : (
          query ? `未找到匹配「${query}」的事件。` : '暂无运行事件。'
        )
      )}
      {view && count > 0 && (
        <>
          <div className="tf-tabular">
            已展示 {count} / {view.totalEvents} 条{repliesMode ? (hasUser ? '对话' : '回复') : '事件'}
          </div>
          {view.events.map(event => (
            repliesMode ? (
              <SessionReplyCard
                key={event.index}
                event={event}
                pointId={pointId}
                runId={view.runId}
              />
            ) : (
              <SessionEventRow
                key={event.index}
                event={event}
                pointId={pointId}
                runId={view.runId}
                targetPointTitle={event.targetPointId ? pointsById.get(event.targetPointId)?.title : undefined}
                onJumpTarget={id => onNavigatePoint(id, event.kind === 'graph_op' ? 'overview' : 'session', true)}
              />
            )
          ))}
          {remaining > 0 && (
            <button
              type="button"
              className="tf-btn"
              disabled={loading}
              onClick={loadMore}
            >
              {loading && <Loader2 size={14} className="animate-spin" />}
              {remaining <= SESSION_PAGE_LIMIT ? '加载全部' : '加载更多'}（剩余 {remaining} 条）
            </button>
          )}
        </>
      )}
    </div>
  );
}

function SessionReplyCard({
  event, pointId, runId,
}: {
  event: SessionEvent;
  pointId: string;
  runId: string | null;
}) {
  const [showRaw, setShowRaw] = useState(false);
  const [detail, setDetail] = useState<SessionEvent | null>(null);
  const [rawRequested, setRawRequested] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const current = detail ?? event;
  const isUser = event.kind === 'user';
  const label = EVENT_KIND_LABEL[event.kind];
  const title = event.title && event.title !== label ? event.title : '';

  const loadDetail = async (includeRaw: boolean) => {
    if (loading) return;
    setLoading(true);
    setError(null);
    try {
      const full = await fetchFullSessionEvent(pointId, runId, event, includeRaw);
      setDetail(full);
      setRawRequested(includeRaw);
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <article className="tf-reply-card" data-role={isUser ? 'user' : 'assistant'}>
      <header className="tf-reply-header">
        <span className="tf-mono">#{event.index}</span>
        <span className="tf-badge">{label}</span>
        {title && <strong className="tf-clamp-1" title={title}>{title}</strong>}
        <div className="tf-reply-meta">
          <time dateTime={event.timestamp}>{formatRelativeTime(event.timestamp)}</time>
          <button
            type="button"
            className="tf-btn tf-btn-sm tf-btn-ghost"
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
      </header>
      <div className="tf-reply-body">
        {loading && <span role="status">正在读取完整内容…</span>}
        {error && (
          <div role="alert">
            {error}{' '}
            <button type="button" className="tf-btn tf-btn-sm" onClick={() => void loadDetail(showRaw)}>
              重试
            </button>
          </div>
        )}
        {showRaw ? (
          !loading && !error && <pre>{JSON.stringify(current, null, 2)}</pre>
        ) : isUser ? (
          <div className="tf-reply-user-text">{current.text}</div>
        ) : (
          <MarkdownView text={current.text} />
        )}
        {!showRaw && current.truncated && !loading && (
          <div className="tf-reply-more">
            <button
              type="button"
              className="tf-btn tf-btn-sm"
              onClick={() => void loadDetail(false)}
            >
              展开全文{current.originalLength ? `（共 ${current.originalLength.toLocaleString()} 字）` : ''}
            </button>
          </div>
        )}
      </div>
    </article>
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
  const isError = isErrorEvent(event);
  const isCrossRead = event.kind === 'cross_read';
  const preview = event.text;
  const title = event.title || event.toolName;

  const loadDetail = async (includeRaw: boolean) => {
    if (loading) return;
    setLoading(true);
    setError(null);
    try {
      const full = await fetchFullSessionEvent(pointId, runId, event, includeRaw);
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
        <span className="tf-clamp-1" title={title}>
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
            {event.targetPointId && targetPointTitle && (
              <button
                type="button"
                className="tf-badge tf-badge-xread"
                title={targetPointTitle}
                onClick={() => onJumpTarget(event.targetPointId!)}
              >
                {event.kind === 'graph_op' ? <GitFork size={11} /> : <BookOpen size={11} />}
                <span className="tf-clamp-1">跳转到 {targetPointTitle}</span>
                <ArrowRight size={11} />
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
            !loading && !error && <pre>{JSON.stringify(current, null, 2)}</pre>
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

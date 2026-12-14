import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
import { MarkdownView } from './MarkdownView.tsx';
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

export function PointDrawer({
  point,
  task,
  allPoints,
  edges,
  runs,
  crossReads,
  liveRunIds,
  harnesses,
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
  const [runContextMode, setRunContextMode] = useState<'auto' | 'fresh'>('auto');
  const [contextPlan, setContextPlan] = useState<PointContextPlan | null>(null);
  const [showCompiledPrompt, setShowCompiledPrompt] = useState(false);
  const [promptViewSource, setPromptViewSource] = useState<'next' | 'last'>('next');

  useEffect(() => {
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
  }, [point.id, point.harness, point.version, edges.length, runs.length, runContextMode]);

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

  // Session Microscope state
  const [sessionLevel, setSessionLevel] = useState<'card' | 'index' | 'slice'>(
    'index',
  );
  const [selectedRunId, setSelectedRunId] = useState<string>('');
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [sessionView, setSessionView] = useState<SessionView | null>(null);
  const [sessionEvents, setSessionEvents] = useState<SessionEvent[]>([]);
  const [sessionLoading, setSessionLoading] = useState(false);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [expandedEvents, setExpandedEvents] = useState<Set<number>>(new Set());
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [autoScroll, setAutoScroll] = useState(true);
  const sessionScrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setSelectedRunId('');
    setSearchQuery('');
    setDebouncedQuery('');
    setExpandedEvents(new Set());
    setAutoScroll(true);
  }, [point.id]);

  useEffect(() => {
    const t = window.setTimeout(() => setDebouncedQuery(searchQuery.trim()), 250);
    return () => window.clearTimeout(t);
  }, [searchQuery]);

  const loadSession = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (!opts?.silent) setSessionLoading(true);
      setSessionError(null);
      try {
        const data = await fetchPointSession(point.id, {
          level: sessionLevel,
          from: 0,
          limit: SESSION_PAGE_LIMIT,
          query: debouncedQuery || undefined,
          runId: selectedRunId || undefined,
        });
        setSessionView(data);
        setSessionEvents(data.events);
      } catch (err) {
        setSessionError(getErrorMessage(err));
      } finally {
        if (!opts?.silent) setSessionLoading(false);
      }
    },
    [point.id, sessionLevel, debouncedQuery, selectedRunId],
  );

  useEffect(() => {
    if (tab !== 'session') return;
    void loadSession();
  }, [tab, loadSession]);

  // Live refresh on SSE run.event / point updates while inspecting session
  useEffect(() => {
    if (tab !== 'session') return;
    if (liveEventTick === 0) return;
    void loadSession({ silent: true });
  }, [tab, liveEventTick, loadSession]);

  // Auto-scroll to bottom when live streaming and autoScroll is enabled
  useEffect(() => {
    if (tab !== 'session' || !live || !autoScroll) return;
    const el = sessionScrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [tab, live, autoScroll, sessionEvents.length]);

  const handleLoadMoreEvents = async () => {
    if (!sessionView || loadingMore) return;
    setLoadingMore(true);
    try {
      const nextFrom = sessionEvents.length;
      const more = await fetchPointSession(point.id, {
        level: sessionLevel,
        from: nextFrom,
        limit: SESSION_PAGE_LIMIT,
        query: debouncedQuery || undefined,
        runId: selectedRunId || undefined,
      });
      setSessionView(more);
      setSessionEvents((prev) => {
        const seen = new Set(prev.map((e) => e.index));
        const merged = [...prev];
        for (const ev of more.events) {
          if (!seen.has(ev.index)) merged.push(ev);
        }
        return merged;
      });
    } catch (err) {
      setSessionError(getErrorMessage(err));
    } finally {
      setLoadingMore(false);
    }
  };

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

  // Separate outgoing reads (this point read another) and incoming reads (another read this point)
  const { outgoingCrossReads, incomingCrossReads } = useMemo(() => {
    const merged = [
      ...(sessionView?.card.crossReads ?? []),
      ...crossReads.filter(
        (cr) => cr.callerPointId === point.id || cr.targetPointId === point.id,
      ),
    ];
    const outMap = new Map<string, CrossReadRecord>();
    const inMap = new Map<string, CrossReadRecord>();

    for (const cr of merged) {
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
  }, [sessionView?.card.crossReads, crossReads, point.id]);

  const harnessInfo = harnesses.find((h) => h.kind === point.harness);
  const modelOptions = harnessInfo?.models ?? [];

  const effectiveNativeSessionId =
    sessionView?.nativeSessionId ?? point.nativeSessionId;
  const effectiveHarness = sessionView?.harness ?? point.harness;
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
                默认{harnessInfo?.defaultModel ? ` (${harnessInfo.defaultModel})` : ''}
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
                    contextPlan?.kvCacheReuse
                      ? contextPlan.strategySummary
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
          {contextPlan && (contextPlan.upstreams.length > 0 || contextPlan.lastRunPrompt) && (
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
                  <span
                    className={`tf-badge ${contextPlan.kvCacheReuse ? 'tf-badge-done' : ''}`}
                    style={{ height: 20, padding: '0 6px' }}
                  >
                    {contextPlan.sessionStrategy === 'fork_upstream'
                      ? 'Fork 复用 KV Cache'
                      : contextPlan.sessionStrategy === 'append_upstream'
                        ? '续接复用 KV Cache'
                        : '洁净新会话'}
                  </span>
                </div>

                {contextPlan.upstreams.some((u) => u.hasNativeSession && u.harness === point.harness) && (
                  <div className="tf-segmented" style={{ height: 26, padding: 2 }} role="group" aria-label="会话上下文模式">
                    <button
                      type="button"
                      className="tf-segmented-item"
                      style={{ height: 20, padding: '0 8px', fontSize: 'var(--text-caption)' }}
                      data-active={runContextMode === 'auto' ? 'true' : 'false'}
                      onClick={() => setRunContextMode('auto')}
                    >
                      复用 Cache
                    </button>
                    <button
                      type="button"
                      className="tf-segmented-item"
                      style={{ height: 20, padding: '0 8px', fontSize: 'var(--text-caption)' }}
                      data-active={runContextMode === 'fresh' ? 'true' : 'false'}
                      onClick={() => setRunContextMode('fresh')}
                    >
                      洁净新建
                    </button>
                  </div>
                )}
              </div>

              {contextPlan.upstreams.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {contextPlan.upstreams.map((up) => (
                    <div
                      key={up.pointId}
                      style={{
                        padding: '8px 10px',
                        borderRadius: 'var(--radius-tight)',
                        border: '1px solid var(--color-border)',
                        background: 'var(--color-canvas)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 4,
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
                            ? '继承前缀 · Cache'
                            : up.delivery === 'inline_text'
                              ? '直接内联文本'
                              : '摘要 + 按需跨读'}
                        </span>
                      </div>
                      <div style={{ fontSize: 'var(--text-caption)', color: 'var(--color-muted)' }}>
                        {up.reason}
                      </div>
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

      {/* Tab 2: Session Microscope */}
      {tab === 'session' && (
        <div
          style={{
            flex: 1,
            minHeight: 0,
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
          }}
        >
          {/* Session Controls Bar */}
          <div
            style={{
              padding: '10px 16px',
              borderBottom: '1px solid var(--color-border)',
              background: 'var(--color-canvas)',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
              flexShrink: 0,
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
              {/* Progressive Zoom Switcher */}
              <div className="tf-segmented" role="tablist" aria-label="Session 透视层级">
                {(
                  [
                    { key: 'card', label: 'L0 卡片' },
                    { key: 'index', label: 'L1 索引' },
                    { key: 'slice', label: 'L2 原始轨迹' },
                  ] as const
                ).map((lvl) => (
                  <button
                    key={lvl.key}
                    type="button"
                    role="tab"
                    aria-selected={sessionLevel === lvl.key}
                    className="tf-segmented-item"
                    data-active={sessionLevel === lvl.key ? 'true' : 'false'}
                    onClick={() => setSessionLevel(lvl.key)}
                  >
                    {lvl.label}
                  </button>
                ))}
              </div>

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
                      {r.usage?.durationMs
                        ? ` (${formatDuration(r.usage.durationMs)})`
                        : ''}
                    </option>
                  ))}
                </select>
              )}
            </div>

            {/* Search box for L1 / L2 */}
            {sessionLevel !== 'card' && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <div style={{ position: 'relative', flex: 1 }}>
                  <Search
                    size={13}
                    aria-hidden="true"
                    style={{
                      position: 'absolute',
                      left: 9,
                      top: '50%',
                      transform: 'translateY(-50%)',
                      color: 'var(--color-muted)',
                      pointerEvents: 'none',
                    }}
                  />
                  <input
                    className="tf-input"
                    style={{ height: 28, paddingLeft: 28, fontSize: 'var(--text-caption)' }}
                    placeholder="在轨迹中搜索关键字、工具名或路径…"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    aria-label="搜索 Session 事件"
                  />
                </div>
                <button
                  type="button"
                  className="tf-icon-btn"
                  style={{ width: 28, height: 28 }}
                  onClick={() => void loadSession()}
                  title="刷新轨迹"
                  aria-label="刷新轨迹"
                >
                  <RefreshCw
                    size={13}
                    className={sessionLoading ? 'animate-spin' : ''}
                  />
                </button>
              </div>
            )}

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
                  const targetTitle =
                    cr.targetTitle ||
                    pointsById.get(cr.targetPointId)?.title ||
                    cr.targetPointId;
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
                      style={{ cursor: 'pointer' }}
                      onClick={() =>
                        onNavigatePoint(cr.targetPointId, 'session', true)
                      }
                      title={`点击跳转到 ${targetTitle} 的 Session`}
                    >
                      <span>读</span>
                      <span className="tf-clamp-1" style={{ maxWidth: 160 }}>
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
          </div>

          {/* Session Scrollable Viewport */}
          <div
            ref={sessionScrollRef}
            onScroll={(e) => {
              const el = e.currentTarget;
              const atBottom =
                el.scrollHeight - el.scrollTop - el.clientHeight < 48;
              setAutoScroll(atBottom);
            }}
            style={{
              flex: 1,
              minHeight: 0,
              overflowY: 'auto',
              padding: '14px 16px 24px',
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
              position: 'relative',
            }}
          >
            {sessionError && (
              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: 'var(--radius-tight)',
                  border: '1px solid var(--color-danger)',
                  background: 'var(--color-danger-soft)',
                  color: 'var(--color-danger)',
                  fontSize: 'var(--text-caption)',
                }}
              >
                读取 Session 失败：{sessionError}
              </div>
            )}

            {sessionLoading && !sessionView ? (
              <div
                style={{
                  padding: '32px 0',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 8,
                  color: 'var(--color-muted)',
                }}
              >
                <Loader2 size={15} className="animate-spin" />
                <span>正在加载 Session…</span>
              </div>
            ) : sessionLevel === 'card' ? (
              <SessionCardView
                card={sessionView?.card ?? {
                  pointId: point.id,
                  title: point.title,
                  status: point.status,
                  harness: point.harness,
                  version: point.version,
                  lockedByHuman: point.lockedByHuman,
                  conclusion: point.conclusion,
                  pendingQuestion: point.pendingQuestion,
                  staleReason: point.staleReason,
                  nativeSessionId: point.nativeSessionId,
                  crossReads: outgoingCrossReads,
                }}
                latestRun={latestRun}
              />
            ) : sessionEvents.length === 0 ? (
              <div
                style={{
                  padding: '32px 0',
                  textAlign: 'center',
                  color: 'var(--color-muted)',
                }}
              >
                {debouncedQuery
                  ? `未找到匹配「${debouncedQuery}」的事件。`
                  : '暂无可展示的运行事件。'}
              </div>
            ) : (
              <>
                <div
                  className="tf-mono tf-tabular"
                  style={{
                    fontSize: 'var(--text-caption)',
                    color: 'var(--color-muted)',
                    display: 'flex',
                    justifyContent: 'space-between',
                  }}
                >
                  <span>
                    已展示 {sessionEvents.length} / {sessionView?.totalEvents ?? sessionEvents.length} 条事件
                  </span>
                  {live && !autoScroll && (
                    <button
                      type="button"
                      className="tf-btn tf-btn-sm"
                      style={{ height: 22, padding: '0 6px' }}
                      onClick={() => {
                        setAutoScroll(true);
                        if (sessionScrollRef.current) {
                          sessionScrollRef.current.scrollTop =
                            sessionScrollRef.current.scrollHeight;
                        }
                      }}
                    >
                      <ArrowDown size={11} />
                      <span>跟随最新</span>
                    </button>
                  )}
                </div>

                {sessionEvents.map((ev) => (
                  <SessionEventRow
                    key={ev.index}
                    event={ev}
                    level={sessionLevel}
                    expanded={expandedEvents.has(ev.index)}
                    onToggleExpand={() =>
                      setExpandedEvents((prev) => {
                        const next = new Set(prev);
                        if (next.has(ev.index)) next.delete(ev.index);
                        else next.add(ev.index);
                        return next;
                      })
                    }
                    targetPointTitle={
                      ev.targetPointId
                        ? pointsById.get(ev.targetPointId)?.title ?? ev.targetPointId
                        : undefined
                    }
                    onJumpTarget={(targetId) =>
                      onNavigatePoint(targetId, 'session', true)
                    }
                  />
                ))}

                {sessionView && sessionEvents.length < sessionView.totalEvents && (
                  <button
                    type="button"
                    className="tf-btn"
                    style={{ alignSelf: 'center', marginTop: 6 }}
                    disabled={loadingMore}
                    onClick={() => void handleLoadMoreEvents()}
                  >
                    {loadingMore ? (
                      <Loader2 size={14} className="animate-spin" />
                    ) : null}
                    <span>
                      加载更多（剩余{' '}
                      {sessionView.totalEvents - sessionEvents.length} 条）
                    </span>
                  </button>
                )}
              </>
            )}
          </div>
        </div>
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

function SessionCardView({
  card,
  latestRun,
}: {
  card: SessionView['card'];
  latestRun?: Run;
}) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div
        style={{
          padding: '12px 14px',
          borderRadius: 'var(--radius-card)',
          border: '1px solid var(--color-border)',
          background: 'var(--color-canvas)',
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
        }}
      >
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            gap: 8,
            fontSize: 'var(--text-caption)',
            color: 'var(--color-muted)',
          }}
        >
          <span className="tf-badge tf-mono">
            {getHarnessShortName(card.harness)}
          </span>
          <span className="tf-mono">v{card.version}</span>
          {card.lockedByHuman && (
            <span className="tf-badge" style={{ height: 20 }}>
              <Lock size={10} />
              <span>已锁定</span>
            </span>
          )}
          {latestRun?.usage?.durationMs !== undefined && (
            <span className="tf-mono">
              耗时 {formatDuration(latestRun.usage.durationMs)}
            </span>
          )}
          {latestRun?.usage?.inputTokens !== undefined && (
            <span className="tf-mono tf-tabular">
              in {latestRun.usage.inputTokens.toLocaleString()} / out{' '}
              {(latestRun.usage.outputTokens ?? 0).toLocaleString()}
            </span>
          )}
        </div>

        <div style={{ fontWeight: 600 }}>L0 结论卡片</div>
        {card.conclusion ? (
          <>
            <MarkdownView text={card.conclusion.summary} />
            {card.conclusion.highlights.length > 0 && (
              <ul style={{ margin: 0, paddingLeft: 18, color: 'var(--color-body)', lineHeight: 1.6 }}>
                {card.conclusion.highlights.map((h, i) => (
                  <li key={i}>{h}</li>
                ))}
              </ul>
            )}
            {card.conclusion.artifacts.length > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {card.conclusion.artifacts.map((a, i) => (
                  <span key={i} className="tf-badge tf-mono">
                    {a}
                  </span>
                ))}
              </div>
            )}
          </>
        ) : (
          <div style={{ color: 'var(--color-muted)', fontSize: 'var(--text-caption)' }}>
            暂无已提交的 L0 结论。
          </div>
        )}
      </div>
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

function SessionEventRow({
  event,
  level,
  expanded,
  onToggleExpand,
  targetPointTitle,
  onJumpTarget,
}: {
  event: SessionEvent;
  level: 'index' | 'slice';
  expanded: boolean;
  onToggleExpand: () => void;
  targetPointTitle?: string;
  onJumpTarget: (pointId: string) => void;
}) {
  const isError = event.kind === 'error' || event.status === 'error';
  const isCrossRead = event.kind === 'cross_read' || Boolean(event.targetPointId);
  const showFullText = level === 'slice' || expanded;

  return (
    <div
      style={{
        padding: '8px 10px',
        borderRadius: 'var(--radius-tight)',
        border: isError
          ? '1px solid var(--color-danger)'
          : isCrossRead
            ? '1px solid rgba(0, 112, 243, 0.35)'
            : '1px solid var(--color-border)',
        background: isError
          ? 'var(--color-danger-soft)'
          : isCrossRead
            ? 'var(--color-running-soft)'
            : 'var(--color-surface)',
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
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
        <button
          type="button"
          onClick={onToggleExpand}
          style={{
            flex: 1,
            minWidth: 0,
            border: 'none',
            background: 'transparent',
            padding: 0,
            cursor: 'pointer',
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            textAlign: 'left',
          }}
        >
          {expanded ? (
            <ChevronDown size={13} style={{ color: 'var(--color-muted)', flexShrink: 0 }} />
          ) : (
            <ChevronRight size={13} style={{ color: 'var(--color-muted)', flexShrink: 0 }} />
          )}
          <span
            className="tf-mono tf-tabular"
            style={{ fontSize: 'var(--text-caption)', color: 'var(--color-muted)' }}
          >
            #{event.index}
          </span>
          <span
            className={`tf-badge tf-mono ${
              isError
                ? 'tf-badge-failed'
                : isCrossRead
                  ? 'tf-badge-xread'
                  : ''
            }`}
            style={{ height: 20, padding: '0 6px' }}
          >
            {EVENT_KIND_LABEL[event.kind]}
          </span>
          <span
            className="tf-clamp-1"
            style={{
              fontWeight: 500,
              color: isError ? 'var(--color-danger)' : 'var(--color-ink)',
            }}
          >
            {event.title || event.toolName || event.kind}
          </span>
        </button>

        <span
          className="tf-mono"
          style={{
            fontSize: 'var(--text-caption)',
            color: 'var(--color-muted)',
            flexShrink: 0,
          }}
        >
          {formatRelativeTime(event.timestamp)}
        </span>
      </div>

      {event.targetPointId && (
        <div>
          <button
            type="button"
            className="tf-badge tf-badge-xread"
            style={{ cursor: 'pointer' }}
            onClick={() => onJumpTarget(event.targetPointId!)}
          >
            <BookOpen size={11} />
            <span>跳转到 {targetPointTitle ?? event.targetPointId}</span>
            <ArrowRight size={11} />
          </button>
        </div>
      )}

      {event.text && (
        showFullText && event.kind === 'message' && !isError ? (
          <MarkdownView text={event.text} />
        ) : (
          <div
            className={
              event.kind === 'tool_call' || event.kind === 'tool_result'
                ? 'tf-mono'
                : undefined
            }
            style={{
              fontSize:
                event.kind === 'tool_call' || event.kind === 'tool_result'
                  ? 'var(--text-caption)'
                  : 'var(--text-body)',
              color: isError ? 'var(--color-danger)' : 'var(--color-body)',
              lineHeight: 1.55,
              whiteSpace: showFullText ? 'pre-wrap' : 'nowrap',
              overflow: showFullText ? 'visible' : 'hidden',
              textOverflow: showFullText ? 'clip' : 'ellipsis',
              wordBreak: 'break-word',
            }}
          >
            {event.text}
          </div>
        )
      )}

      {level === 'slice' && expanded && event.raw !== undefined && (
        <pre
          className="tf-mono"
          style={{
            margin: 0,
            padding: 8,
            borderRadius: 'var(--radius-tight)',
            background: 'var(--color-canvas)',
            border: '1px solid var(--color-border)',
            fontSize: 'var(--text-caption)',
            overflowX: 'auto',
            maxHeight: 260,
          }}
        >
          {JSON.stringify(event.raw, null, 2)}
        </pre>
      )}
    </div>
  );
}

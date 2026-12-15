import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Inbox,
  List,
  Loader2,
  Menu,
  Network,
  Plus,
  X,
} from 'lucide-react';
import type { UpdateGoalInput, UpdateSettingsInput } from '../../shared/interfaces.ts';
import {
  HARNESSES,
  type Goal,
  type GoalGraphSnapshot,
  type GoalRemoteConfig,
  type HarnessKind,
  type PlanResult,
  type Point,
  type PointConclusion,
  type ReasoningEffort,
  type Task,
  type TrifoldSseEvent,
} from '../../shared/types.ts';
import {
  answerPoint,
  applyGoalPatch,
  commitOrganizedGoals,
  createEdge,
  createGoal,
  createPoint,
  createTask,
  deleteEdge,
  deleteGoal,
  deletePoint,
  deleteTask,
  fetchGoalGraph,
  fetchGoals,
  fetchHealth,
  forkPoint,
  getErrorMessage,
  importNativeSession,
  importRemoteSession,
  movePoint,
  pickDirectory,
  planGoal,
  runPoint,
  runReadyPoints,
  stopPoint,
  updateGoal,
  updatePoint,
  updateSettings,
  updateTask,
  useTrifoldEvents,
  type HealthResponse,
} from './lib/api.ts';
import { computeReadyPointIds, getHarnessShortName, isPointLive } from './lib/layout.ts';
import { Sidebar, TrifoldLogo } from './components/Sidebar.tsx';
import { CommandBar } from './components/CommandBar.tsx';
import { GraphCanvas, type ViewportTransform } from './components/GraphCanvas.tsx';
import { InboxView } from './components/InboxView.tsx';
import { ListView, summarizeTokens } from './components/ListView.tsx';
import { PointDrawer } from './components/PointDrawer.tsx';
import { ImportSessionModal, type ImportMode, type ImportSelection } from './components/ImportSessionModal.tsx';
import { CreatePointModal } from './components/CreatePointModal.tsx';
import { SettingsModal, type SettingsTab } from './components/SettingsModal.tsx';

type ViewMode = 'graph' | 'inbox' | 'list';

interface ToastItem {
  id: number;
  tone: 'info' | 'warning' | 'error';
  message: string;
}

const STORAGE_THEME_KEY = 'trifold-theme';

export function App() {
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    try {
      return localStorage.getItem(STORAGE_THEME_KEY) === 'dark'
        ? 'dark'
        : 'light';
    } catch {
      return 'light';
    }
  });

  useEffect(() => {
    if (theme === 'dark') {
      document.documentElement.setAttribute('data-theme', 'dark');
    } else {
      document.documentElement.removeAttribute('data-theme');
    }
    try {
      localStorage.setItem(STORAGE_THEME_KEY, theme);
    } catch {
      // Ignore storage failures
    }
  }, [theme]);

  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [healthError, setHealthError] = useState<string | null>(null);
  const [refreshingHealth, setRefreshingHealth] = useState(true);

  const [goals, setGoals] = useState<Goal[]>([]);
  const [goalsLoaded, setGoalsLoaded] = useState(false);
  const [selectedGoalId, setSelectedGoalId] = useState<string | null>(null);
  const currentGoalId = useRef(selectedGoalId);
  currentGoalId.current = selectedGoalId;

  const [snapshot, setSnapshot] = useState<GoalGraphSnapshot | null>(null);
  const [loadingGraph, setLoadingGraph] = useState(false);
  const [graphError, setGraphError] = useState<string | null>(null);

  const [activeView, setActiveView] = useState<ViewMode>('graph');
  const viewports = useRef(new Map<string, ViewportTransform>());
  const [selectedPointId, setSelectedPointId] = useState<string | null>(null);
  const [drawerInitialTab, setDrawerInitialTab] = useState<
    'overview' | 'session'
  >('overview');
  const [jumpBackStack, setJumpBackStack] = useState<
    { id: string; title: string }[]
  >([]);
  const [focusedTaskId, setFocusedTaskId] = useState<string | null>(null);

  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [createPointModal, setCreatePointModal] = useState<{
    open: boolean;
    taskId?: string | null;
    continueFromPointId?: string | null;
  }>({ open: false });
  const [importMode, setImportMode] = useState<ImportMode | null>(null);
  const [settingsTab, setSettingsTab] = useState<SettingsTab | null>(null);

  // Planning can outlive a goal switch, so a preview belongs to the goal it was made for.
  const [preview, setPreview] = useState<{ goalId: string; plan: PlanResult } | null>(null);
  const previewPlan = preview?.goalId === selectedGoalId ? preview.plan : null;
  const [planning, setPlanning] = useState(false);
  const [applyingPreview, setApplyingPreview] = useState(false);
  const [runningReady, setRunningReady] = useState(false);

  const [liveEventTick, setLiveEventTick] = useState(0);
  const [liveText, setLiveText] = useState('');
  useEffect(() => setLiveText(''), [selectedPointId]);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const nextToastId = useRef(1);

  const pushToast = useCallback(
    (message: string, tone: ToastItem['tone'] = 'info') => {
      const id = nextToastId.current++;
      setToasts((prev) => [...prev.slice(-3), { id, tone, message }]);
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, tone === 'error' ? 6500 : 4200);
    },
    [],
  );

  const handleRefreshHealth = useCallback(async (refresh = true) => {
    setRefreshingHealth(true);
    try {
      const next = await fetchHealth({ refresh });
      setHealth(next);
      setHealthError(null);
      if (refresh) {
        const summary = next.harnesses.map(h =>
          `${getHarnessShortName(h.kind)} ${h.available ? '就绪' : '离线'}`,
        );
        pushToast(summary.join(' · '));
      }
    } catch (err) {
      const message = getErrorMessage(err);
      setHealthError(message);
      if (refresh) pushToast(`重新检测失败：${message}`, 'error');
    } finally {
      setRefreshingHealth(false);
    }
  }, [pushToast]);

  // Initial health & goals load
  useEffect(() => {
    void handleRefreshHealth(false);

    void (async () => {
      try {
        const { goals } = await fetchGoals();
        setGoals(goals);
        setSelectedGoalId((goals.find((g) => !g.archived) ?? goals[0])?.id ?? null);
      } catch (err) {
        pushToast(`加载目标列表失败：${getErrorMessage(err)}`, 'error');
      } finally {
        setGoalsLoaded(true);
      }
    })();
  }, [handleRefreshHealth, pushToast]);

  // Load graph snapshot for selected goal
  const refreshGraph = useCallback(
    async (goalId: string, opts?: { silent?: boolean }) => {
      if (goalId !== currentGoalId.current) return;
      if (!opts?.silent) setLoadingGraph(true);
      try {
        const data = await fetchGoalGraph(goalId);
        if (goalId !== currentGoalId.current) return;
        setSnapshot(data);
        setGraphError(null);
        // Keep the goal list in sync with the graph.
        setGoals((prev) =>
          prev.map((g) => (g.id === data.goal.id ? data.goal : g)),
        );
      } catch (err) {
        if (goalId === currentGoalId.current) setGraphError(getErrorMessage(err));
      } finally {
        if (!opts?.silent && goalId === currentGoalId.current) setLoadingGraph(false);
      }
    },
    [],
  );

  useEffect(() => {
    setSelectedPointId(null);
    setJumpBackStack([]);
    setFocusedTaskId(null);
    setSnapshot(null);
    setGraphError(null);
    if (selectedGoalId) void refreshGraph(selectedGoalId);
  }, [selectedGoalId, refreshGraph]);

  // Coalesced SSE refresh so bursty updates never jitter or drop scroll state
  const refreshTimerRef = useRef<number | null>(null);
  const deletingGoalIdRef = useRef<string | null>(null);
  const clearScheduledRefresh = useCallback(() => {
    if (refreshTimerRef.current !== null) {
      window.clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = null;
    }
  }, []);
  const scheduleSilentRefresh = useCallback(
    (goalId: string) => {
      if (deletingGoalIdRef.current === goalId) return;
      if (refreshTimerRef.current !== null) return;
      refreshTimerRef.current = window.setTimeout(() => {
        refreshTimerRef.current = null;
        if (deletingGoalIdRef.current === goalId) return;
        void refreshGraph(goalId, { silent: true });
      }, 180);
    },
    [refreshGraph],
  );

  useEffect(() => clearScheduledRefresh, [selectedGoalId, clearScheduledRefresh]);

  const handleSseEvent = useCallback(
    (ev: TrifoldSseEvent) => {
      if (!selectedGoalId) return;
      if (ev.goalId && ev.goalId !== selectedGoalId) return;

      if (ev.type === 'run.delta') {
        if (ev.pointId === selectedPointId) setLiveText((text) => text + String(ev.payload));
        return;
      }

      if (ev.type === 'run.event') {
        if (ev.pointId && ev.pointId === selectedPointId) {
          setLiveText('');
          setLiveEventTick((n) => n + 1);
        }
        return;
      }

      if (
        ev.type === 'graph.changed' ||
        ev.type === 'run.started' ||
        ev.type === 'run.completed' ||
        ev.type === 'session.cross_read'
      ) {
        scheduleSilentRefresh(selectedGoalId);
        if (ev.pointId && ev.pointId === selectedPointId) {
          setLiveEventTick((n) => n + 1);
        }
      }
    },
    [selectedGoalId, selectedPointId, scheduleSilentRefresh],
  );

  const sseState = useTrifoldEvents(selectedGoalId, handleSseEvent);

  // Keyboard Escape handler (closes modals first, then drawer, then preview)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (importMode) return; // The native dialog handles Escape and guards in-flight writes.
      if (settingsTab) {
        setSettingsTab(null);
        return;
      }
      if (createPointModal.open) {
        setCreatePointModal({ open: false });
        return;
      }
      if (selectedPointId) {
        setSelectedPointId(null);
        setJumpBackStack([]);
        return;
      }
      if (previewPlan) {
        setPreview(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [importMode, settingsTab, createPointModal.open, selectedPointId, previewPlan]);

  // Derived graph collections
  const tasks = snapshot?.tasks ?? [];
  const points = snapshot?.points ?? [];
  const edges = snapshot?.edges ?? [];
  const crossReads = snapshot?.crossReads ?? [];
  const liveRunIds = snapshot?.liveRunIds ?? [];
  const runsByPoint = snapshot?.runsByPoint ?? {};
  const goalUsage = useMemo(
    () => summarizeTokens(Object.values(runsByPoint).flat()),
    [runsByPoint],
  );

  const pointsById = useMemo(
    () => new Map(points.map((p) => [p.id, p])),
    [points],
  );

  const selectedPoint = selectedPointId
    ? (pointsById.get(selectedPointId) ?? null)
    : null;

  const attentionCount = useMemo(
    () =>
      points.filter(
        (p) =>
          p.status === 'needs_human' ||
          p.status === 'stale' ||
          p.status === 'failed',
      ).length,
    [points],
  );

  const staleCount = useMemo(
    () => points.filter((p) => p.status === 'stale').length,
    [points],
  );

  const autoSpawnedCount = useMemo(
    () => points.filter((p) => Boolean(p.spawnedByRunId)).length,
    [points],
  );

  const livePointCount = useMemo(
    () => points.filter((p) => isPointLive(p, liveRunIds)).length,
    [points, liveRunIds],
  );

  const readyCount = useMemo(
    () => computeReadyPointIds(points, edges, false).length,
    [points, edges],
  );

  const defaultHarness: HarnessKind = useMemo(() => {
    const available = (kind: HarnessKind) => health?.harnesses.find((h) => h.kind === kind)?.available;
    return HARNESSES.find(available) ?? 'codex';
  }, [health]);

  // Action Handlers
  const handleSelectPoint = (
    pointId: string,
    tab: 'overview' | 'session' = 'overview',
    recordBack = false,
  ) => {
    if (recordBack && selectedPoint && selectedPoint.id !== pointId) {
      setJumpBackStack((prev) => [
        ...prev.slice(-6),
        { id: selectedPoint.id, title: selectedPoint.title },
      ]);
    } else if (!recordBack) {
      setJumpBackStack([]);
    }
    setDrawerInitialTab(tab);
    setSelectedPointId(pointId);
  };

  const handleJumpBack = () => {
    setJumpBackStack((prev) => {
      const last = prev[prev.length - 1];
      if (!last) return prev;
      setSelectedPointId(last.id);
      return prev.slice(0, -1);
    });
  };

  const handleCreateGoal = async (data: {
    title: string;
    description?: string;
    cwd?: string;
    remote?: GoalRemoteConfig | null;
  }) => {
    try {
      const { goal } = await createGoal(data);
      setGoals((prev) => [goal, ...prev]);
      setSelectedGoalId(goal.id);
      pushToast(`已创建目标「${goal.title}」`);
    } catch (err) {
      pushToast(`创建目标失败：${getErrorMessage(err)}`, 'error');
      throw err;
    }
  };

  const handleUpdateGoal = async (goalId: string, data: UpdateGoalInput) => {
    try {
      const { goal, staledPointIds } = await updateGoal(goalId, data);
      if (data.pinned !== undefined || data.archived !== undefined) {
        let ordered: Goal[];
        try {
          ordered = (await fetchGoals()).goals;
        } catch (err) {
          ordered = goals.map((g) => g.id === goalId ? goal : g);
          pushToast(`刷新目标列表失败：${getErrorMessage(err)}`, 'error');
        }
        setGoals(ordered);
        if (data.archived) {
          const next = ordered.find((g) => !g.archived);
          if (next) setSelectedGoalId((id) => id === goalId ? next.id : id);
        }
        if (data.archived !== undefined) pushToast(goal.archived ? '目标已归档' : '已取消归档');
        else pushToast(goal.pinned ? '目标已置顶' : '已取消置顶');
        return;
      }
      setGoals((prev) => prev.map((g) => (g.id === goalId ? goal : g)));
      await refreshGraph(goalId, { silent: true });
      if (staledPointIds && staledPointIds.length > 0) {
        pushToast(`目标设置已保存，${staledPointIds.length} 个探索点标为需重算`, 'warning');
      } else {
        pushToast('目标设置已保存');
      }
    } catch (err) {
      pushToast(`更新目标失败：${getErrorMessage(err)}`, 'error');
      throw err;
    }
  };

  const handleDeleteGoal = async (goalId: string) => {
    deletingGoalIdRef.current = goalId;
    if (currentGoalId.current === goalId) clearScheduledRefresh();
    try {
      await deleteGoal(goalId);
      viewports.current.delete(goalId);
      if (currentGoalId.current === goalId) {
        clearScheduledRefresh();
        currentGoalId.current = null;
      }
      setGoals((prev) => {
        const next = prev.filter((g) => g.id !== goalId);
        if (selectedGoalId === goalId) {
          setSelectedGoalId(next[0]?.id ?? null);
        }
        return next;
      });
      pushToast('目标已删除');
    } catch (err) {
      pushToast(`删除目标失败：${getErrorMessage(err)}`, 'error');
    } finally {
      if (deletingGoalIdRef.current === goalId) deletingGoalIdRef.current = null;
    }
  };

  const handleCreateTask = async (data: {
    title: string;
    description?: string;
  }) => {
    if (!selectedGoalId) return;
    try {
      await createTask(selectedGoalId, data);
      await refreshGraph(selectedGoalId, { silent: true });
    } catch (err) {
      pushToast(`创建任务失败：${getErrorMessage(err)}`, 'error');
      throw err;
    }
  };

  const handleUpdateTask = async (
    taskId: string,
    data: { title?: string; description?: string },
  ) => {
    if (!selectedGoalId) return;
    try {
      const res = await updateTask(taskId, data);
      await refreshGraph(selectedGoalId, { silent: true });
      if (res.staledPointIds.length > 0) {
        pushToast(`任务已保存，${res.staledPointIds.length} 个探索点标为需重算`, 'warning');
      } else {
        pushToast('任务已保存');
      }
    } catch (err) {
      pushToast(`更新任务失败：${getErrorMessage(err)}`, 'error');
      throw err;
    }
  };

  const handleDeleteTask = async (taskId: string) => {
    if (!selectedGoalId) return;
    try {
      await deleteTask(taskId);
      setFocusedTaskId((cur) => (cur === taskId ? null : cur));
      if (selectedPoint?.taskId === taskId) {
        setSelectedPointId(null);
        setJumpBackStack([]);
      }
      await refreshGraph(selectedGoalId, { silent: true });
      pushToast('任务已删除');
    } catch (err) {
      pushToast(`删除任务失败：${getErrorMessage(err)}`, 'error');
    }
  };

  const handleCreatePoint = async (data: {
    taskId?: string;
    newTaskTitle?: string;
    title: string;
    prompt: string;
    harness: HarnessKind;
    model?: string | null;
    dependsOn: string[];
    insertBefore: string[];
    autoRun?: boolean;
  }) => {
    if (!selectedGoalId) return;
    try {
      let targetTaskId = data.taskId;
      if (!targetTaskId) {
        const { task } = await createTask(selectedGoalId, {
          title: data.newTaskTitle || '默认任务',
        });
        targetTaskId = task.id;
      }
      const res = await createPoint(selectedGoalId, {
        taskId: targetTaskId,
        title: data.title,
        prompt: data.prompt,
        lockedByHuman: true,
        harness: data.harness,
        model: data.model ?? undefined,
        dependsOn: data.dependsOn,
        insertBefore: data.insertBefore,
      });
      if (data.autoRun) {
        try {
          await runPoint(res.point.id, { mode: 'auto' });
        } catch (runErr) {
          pushToast(`节点已创建，但启动运行失败：${getErrorMessage(runErr)}`, 'error');
        }
      }
      await refreshGraph(selectedGoalId, { silent: true });
      handleSelectPoint(res.point.id, data.autoRun ? 'session' : 'overview');
    } catch (err) {
      pushToast(`创建探索点失败：${getErrorMessage(err)}`, 'error');
      throw err;
    }
  };

  const handleUpdatePoint = async (
    pointId: string,
    body: {
      title?: string;
      prompt?: string;
      lockedByHuman?: boolean;
      harness?: HarnessKind;
      model?: string | null;
      conclusion?: PointConclusion | null;
    },
  ) => {
    if (!selectedGoalId) return;
    try {
      const res = await updatePoint(pointId, body);
      await refreshGraph(selectedGoalId, { silent: true });
      if (res.staledPointIds.length > 0) {
        pushToast(
          `已保存变更，并将 ${res.staledPointIds.length} 个下游探索点标记为需重算`,
          'warning',
        );
      }
    } catch (err) {
      pushToast(`保存失败：${getErrorMessage(err)}`, 'error');
      throw err;
    }
  };

  const handleMovePoint = async (pointId: string, goal: Goal, task?: Task) => {
    const { sourceGoalId, targetGoalId } = await movePoint(pointId, {
      targetGoalId: goal.id,
      targetTaskId: task?.id,
    });
    if (sourceGoalId !== targetGoalId) {
      setSelectedPointId((id) => id === pointId ? null : id);
      setJumpBackStack([]);
    }
    await refreshGraph(sourceGoalId, { silent: true });
    pushToast(`已移入「${goal.title}」·「${task?.title ?? '主线任务'}」`);
  };

  const handleDeletePoint = async (pointId: string) => {
    if (!selectedGoalId) return;
    try {
      await deletePoint(pointId);
      if (selectedPointId === pointId) {
        setSelectedPointId(null);
        setJumpBackStack([]);
      }
      await refreshGraph(selectedGoalId, { silent: true });
      pushToast('探索点已删除');
    } catch (err) {
      pushToast(`删除探索点失败：${getErrorMessage(err)}`, 'error');
    }
  };

  /** Asks before a run whose result would go stale because its inputs are unfinished. */
  const confirmRun = (pointId: string): boolean => {
    const unfinished = edges
      .filter((e) => e.toPointId === pointId)
      .map((e) => pointsById.get(e.fromPointId))
      .filter((p) => p && p.status !== 'done');
    return (
      unfinished.length === 0 ||
      window.confirm(
        `以下上游还没完成：\n${unfinished.map((p) => `· ${p?.title}`).join('\n')}\n\n现在运行会消耗额度，且结果会被标为过期。仍要运行吗？`,
      )
    );
  };

  /** Resolves to false when the user declines the run, so the form keeps its draft. */
  const handleAnswerPoint = async (
    pointId: string,
    body: { answer: string; rerunPoint?: boolean },
  ): Promise<boolean> => {
    if (!selectedGoalId || (body.rerunPoint && !confirmRun(pointId))) return false;
    try {
      const res = await answerPoint(pointId, body);
      await refreshGraph(selectedGoalId, { silent: true });
      if (res.staledPointIds.length > 0) {
        pushToast(
          `已确认决定，${res.staledPointIds.length} 个下游探索点标为需重算`,
          'warning',
        );
      } else {
        pushToast(body.rerunPoint ? '已确认决定并继续执行' : '已记录决定并锁定节点');
      }
      return true;
    } catch (err) {
      pushToast(`提交决定失败：${getErrorMessage(err)}`, 'error');
      throw err;
    }
  };

  const handleRunPoint = async (
    pointId: string,
    body?: {
      mode?: 'auto' | 'fresh' | 'resume';
      harness?: HarnessKind;
      model?: string;
      inheritFromPointId?: string | null;
    },
  ) => {
    if (!selectedGoalId) return;
    if (!confirmRun(pointId)) return;
    try {
      await runPoint(pointId, body);
      await refreshGraph(selectedGoalId, { silent: true });
    } catch (err) {
      pushToast(`启动运行失败：${getErrorMessage(err)}`, 'error');
    }
  };

  const handleStopPoint = async (pointId: string) => {
    if (!selectedGoalId) return;
    try {
      await stopPoint(pointId);
      await refreshGraph(selectedGoalId, { silent: true });
      pushToast('已发送停止信号');
    } catch (err) {
      pushToast(`停止运行失败：${getErrorMessage(err)}`, 'error');
    }
  };

  const handleForkPoint = async (pointId: string) => {
    if (!selectedGoalId) return;
    try {
      const res = await forkPoint(pointId);
      await refreshGraph(selectedGoalId, { silent: true });
      handleSelectPoint(res.point.id, 'overview');
      pushToast(`已分叉出新探索点「${res.point.title}」`);
    } catch (err) {
      pushToast(`分叉失败：${getErrorMessage(err)}`, 'error');
    }
  };

  const handleCreateEdge = async (body: {
    fromPointId: string;
    toPointId: string;
  }) => {
    if (!selectedGoalId) return;
    try {
      await createEdge(selectedGoalId, body);
      await refreshGraph(selectedGoalId, { silent: true });
    } catch (err) {
      pushToast(`添加关联失败：${getErrorMessage(err)}`, 'error');
      throw err;
    }
  };

  const handleDeleteEdge = async (edgeId: string) => {
    if (!selectedGoalId) return;
    try {
      await deleteEdge(edgeId);
      await refreshGraph(selectedGoalId, { silent: true });
    } catch (err) {
      pushToast(`删除连线失败：${getErrorMessage(err)}`, 'error');
    }
  };

  const handleRunReady = async (includeStale: boolean) => {
    if (!selectedGoalId || runningReady) return;
    setRunningReady(true);
    try {
      const res = await runReadyPoints(selectedGoalId, { includeStale });
      await refreshGraph(selectedGoalId, { silent: true });
      if (res.startedRuns.length === 0) {
        pushToast('当前没有可立即启动的就绪探索点');
      } else {
        pushToast(`已并行启动 ${res.startedRuns.length} 个探索点`);
      }
    } catch (err) {
      pushToast(`推进就绪点失败：${getErrorMessage(err)}`, 'error');
    } finally {
      setRunningReady(false);
    }
  };

  const handlePlan = async (instruction: string, harness: HarnessKind) => {
    if (!selectedGoalId) return;
    const goalId = selectedGoalId;
    const goalTitle = goals.find((g) => g.id === goalId)?.title;
    setPlanning(true);
    try {
      const result = await planGoal(goalId, {
        instruction,
        harness,
        apply: false,
      });
      setPreview({ goalId, plan: result });
      if (goalId !== currentGoalId.current) {
        pushToast(`「${goalTitle}」的改动预览已生成，切回该目标查看`);
      }
    } catch (err) {
      pushToast(`规划失败：${getErrorMessage(err)}`, 'error');
    } finally {
      setPlanning(false);
    }
  };

  // Apply the exact reviewed GraphPatchOp list atomically via the lock-sovereign server owner
  const handleApplyPreview = async (plan: PlanResult) => {
    if (!selectedGoalId || applyingPreview) return;
    const goalId = selectedGoalId;
    setApplyingPreview(true);
    try {
      const res = await applyGoalPatch(goalId, {
        ops: plan.ops,
        reason: plan.summary ? `应用规划预览: ${plan.summary.slice(0, 60)}` : '应用图谱改动预览',
      });
      setPreview(null);
      if (goalId !== currentGoalId.current) {
        // Switching back reloads this goal's graph.
      } else if (res.snapshot) {
        setSnapshot(res.snapshot);
      } else {
        await refreshGraph(goalId, { silent: true });
      }
      pushToast(
        res.staledPointIds.length > 0
          ? `已应用 ${plan.ops.length} 项改动，${res.staledPointIds.length} 个下游点标记为过期`
          : `已应用 ${plan.ops.length} 项图谱改动`,
        res.staledPointIds.length > 0 ? 'warning' : 'info',
      );
    } catch (err) {
      pushToast(`应用预览失败：${getErrorMessage(err)}`, 'error');
    } finally {
      setApplyingPreview(false);
    }
  };

  const handleCommitGoals = async (body: Parameters<typeof commitOrganizedGoals>[0]) => {
    const result = await commitOrganizedGoals(body);
    const firstId = result.goals[0].goal.id;
    const created = result.goals.filter(entry => entry.created).length;
    // A failed list refresh must not offer to repeat a successful, non-idempotent commit.
    try {
      setGoals((await fetchGoals()).goals);
    } catch (err) {
      const affected = result.goals.map(entry => entry.goal);
      setGoals(prev => [...affected, ...prev.filter(g => !affected.some(a => a.id === g.id))]);
      pushToast(`刷新目标列表失败：${getErrorMessage(err)}`, 'warning');
    }
    setImportMode(null);
    setActiveView('graph');
    if (firstId === selectedGoalId) {
      setFocusedTaskId(null);
      setSelectedPointId(null);
      void refreshGraph(firstId);
    } else {
      setSelectedGoalId(firstId);
    }
    pushToast(`已创建 ${created} 个目标，导入 ${result.totalImportedPoints} 个历史会话`);
  };

  const handleImportNativeSession = async (data: ImportSelection) => {
    if (!selectedGoalId) return;
    const { taskId, newTaskTitle } = data;
    const res = 'remoteKey' in data
      ? await importRemoteSession(selectedGoalId, data.remoteKey, { taskId, newTaskTitle })
      : await importNativeSession(selectedGoalId, {
          taskId: taskId ?? (await createTask(selectedGoalId, { title: newTaskTitle || '导入的原生会话' })).task.id,
          harness: data.harness, sessionId: data.sessionId, path: data.path, title: data.title,
        });
    if (currentGoalId.current !== selectedGoalId) return;
    await refreshGraph(selectedGoalId, { silent: true });
    handleSelectPoint(res.point.id, 'session');
    pushToast(`已导入原生 Session「${res.point.title}」`);
  };

  const handleUpdateSettings = useCallback(
    async (body: UpdateSettingsInput) => {
      try {
        const res = await updateSettings(body);
        setHealthError(null);
        setHealth((prev) =>
          prev
            ? { ...prev, settings: res.settings, harnesses: res.harnesses }
            : { ok: true, settings: res.settings, harnesses: res.harnesses, dataDir: '' },
        );
        const modeLabel = res.settings.permissionMode === 'full-access' ? '完全权限' : '工作区沙盒';
        pushToast(
          body.permissionMode !== undefined
            ? `已切换执行权限为「${modeLabel}」`
            : '已更新默认配置',
        );
      } catch (err) {
        pushToast(`更新配置失败：${getErrorMessage(err)}`, 'error');
      }
    },
    [pushToast],
  );

  const selectedGoal = goals.find((g) => g.id === selectedGoalId);

  return (
    <div className="tf-shell">
      <Sidebar
        open={sidebarOpen}
        onCloseMobile={() => setSidebarOpen(false)}
        theme={theme}
        onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
        health={health}
        healthError={healthError}
        sseState={sseState}
        goals={goals}
        selectedGoalId={selectedGoalId}
        onSelectGoal={(id) => setSelectedGoalId(id)}
        onCreateGoal={handleCreateGoal}
        onUpdateGoal={handleUpdateGoal}
        onDeleteGoal={handleDeleteGoal}
        tasks={tasks}
        points={points}
        focusedTaskId={focusedTaskId}
        onFocusTask={(id) => setFocusedTaskId(id)}
        onCreateTask={handleCreateTask}
        onUpdateTask={handleUpdateTask}
        onDeleteTask={handleDeleteTask}
        onOpenCreatePoint={(taskId) =>
          setCreatePointModal({ open: true, taskId })
        }
        onOpenImportSession={() => {
          setSidebarOpen(false);
          setImportMode('organize');
        }}
        onOpenSettings={(tab) => {
          setSidebarOpen(false);
          setSettingsTab(tab);
        }}
      />

      <main className="tf-main">
        {/* Top Navigation Bar */}
        <header className="tf-topbar">
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              minWidth: 0,
            }}
          >
            <button
              type="button"
              className="tf-icon-btn tf-mobile-only"
              onClick={() => setSidebarOpen(true)}
              aria-label="打开导航侧边栏"
            >
              <Menu size={18} />
            </button>

            {selectedGoal ? (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  minWidth: 0,
                }}
              >
                <h1
                  className="tf-clamp-1"
                  style={{
                    margin: 0,
                    fontSize: 'var(--text-lead)',
                    fontWeight: 600,
                    letterSpacing: '-0.02em',
                  }}
                >
                  {selectedGoal.title}
                </h1>
                {selectedGoal.archived && <span className="tf-badge">已归档</span>}
                {selectedGoal.remote ? (
                  <button
                    type="button"
                    className="tf-badge tf-mono tf-goal-cwd"
                    onClick={() => setImportMode('remote')}
                    aria-label="查看 SSH 会话"
                    title={`查看 SSH 会话 · ${selectedGoal.remote.sshTarget}:${selectedGoal.remote.remoteCwd}\n本地暂存目录：${selectedGoal.cwd}`}
                    style={{ maxWidth: 280, flexShrink: 1, minWidth: 0, cursor: 'pointer' }}
                  >
                    <span className="tf-clamp-1">
                      SSH · {selectedGoal.remote.sshTarget}:{selectedGoal.remote.remoteCwd}
                    </span>
                  </button>
                ) : selectedGoal.cwd ? (
                  <span
                    className="tf-mono tf-clamp-1 tf-goal-cwd"
                    title={selectedGoal.cwd}
                    style={{
                      fontSize: 'var(--text-caption)',
                      color: 'var(--color-muted)',
                      maxWidth: 220,
                    }}
                  >
                    {selectedGoal.cwd}
                  </span>
                ) : null}
                {livePointCount > 0 && (
                  <span className="tf-badge tf-badge-running tf-tabular">
                    <span className="tf-dot tf-dot-running-live" />
                    <span>{livePointCount} 运行中</span>
                  </span>
                )}
                {goalUsage && (
                  <span
                    className="tf-badge tf-mono tf-tabular"
                    style={{ flexShrink: 0, maxWidth: '50%' }}
                    title={`Goal 累计\n${goalUsage.detail}`}
                  >
                    <span className="tf-clamp-1">{goalUsage.label}</span>
                  </span>
                )}
              </div>
            ) : (
              <span
                style={{
                  fontWeight: 600,
                  fontSize: 'var(--text-lead)',
                  color: 'var(--color-muted)',
                }}
              >
                Trifold
              </span>
            )}
          </div>

          {/* View Switcher — Attention Inbox badge stays quiet/hidden when count === 0 */}
          {selectedGoal && (
            <div className="tf-segmented" role="tablist" aria-label="视图切换">
              <button
                type="button"
                role="tab"
                aria-selected={activeView === 'graph'}
                className="tf-segmented-item"
                data-active={activeView === 'graph' ? 'true' : 'false'}
                onClick={() => setActiveView('graph')}
              >
                <Network size={14} />
                <span>图谱</span>
              </button>

              <button
                type="button"
                role="tab"
                aria-selected={activeView === 'inbox'}
                className="tf-segmented-item"
                data-active={activeView === 'inbox' ? 'true' : 'false'}
                onClick={() => setActiveView('inbox')}
              >
                <Inbox size={14} />
                <span>待拍板</span>
                {attentionCount > 0 && (
                  <span
                    className="tf-mono tf-tabular"
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      minWidth: 18,
                      height: 18,
                      padding: '0 5px',
                      borderRadius: 9999,
                      fontSize: 'var(--text-caption)',
                      fontWeight: 600,
                      background: 'var(--color-warning)',
                      color: '#171717',
                    }}
                  >
                    {attentionCount}
                  </span>
                )}
              </button>

              <button
                type="button"
                role="tab"
                aria-selected={activeView === 'list'}
                className="tf-segmented-item"
                data-active={activeView === 'list' ? 'true' : 'false'}
                onClick={() => setActiveView('list')}
              >
                <List size={14} />
                <span>列表</span>
              </button>
            </div>
          )}
        </header>

        {/* Natural-Language Command Bar (only when a Goal is active) */}
        {selectedGoal && (
          <CommandBar
            disabled={snapshot?.goal.id !== selectedGoalId}
            goal={selectedGoal}
            onToggleAutoAdvance={(autoAdvance) => handleUpdateGoal(selectedGoal.id, { autoAdvance })}
            defaultHarness={defaultHarness}
            readyCount={readyCount}
            staleCount={staleCount}
            pointsById={pointsById}
            edges={edges}
            previewPlan={previewPlan}
            planning={planning}
            applyingPreview={applyingPreview}
            runningReady={runningReady}
            onPlan={handlePlan}
            onApplyPreview={handleApplyPreview}
            onDismissPreview={() => setPreview(null)}
            onOpenInbox={() => setActiveView('inbox')}
            onOpenCreatePoint={() =>
              setCreatePointModal({ open: true, taskId: focusedTaskId })
            }
            onRunReady={handleRunReady}
          />
        )}

        {/* Main Workspace Body */}
        <div className="tf-workspace-body">
          {!goalsLoaded ? (
            <div
              style={{
                flex: 1,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 8,
                color: 'var(--color-muted)',
              }}
            >
              <Loader2 size={16} className="animate-spin" />
              <span>正在连接 Trifold 控制面…</span>
            </div>
          ) : !selectedGoal ? (
            <EmptyGoalWorkspace onCreateGoal={handleCreateGoal} />
          ) : graphError && !snapshot ? (
            <div
              style={{
                flex: 1,
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 12,
                padding: 24,
              }}
            >
              <div
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 8,
                  color: 'var(--color-danger)',
                }}
              >
                <AlertCircle size={18} />
                <span>加载图谱失败：{graphError}</span>
              </div>
              <button
                type="button"
                className="tf-btn"
                onClick={() => selectedGoalId && void refreshGraph(selectedGoalId)}
              >
                重试
              </button>
            </div>
          ) : loadingGraph && !snapshot ? (
            <div
              style={{
                flex: 1,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 8,
                color: 'var(--color-muted)',
              }}
            >
              <Loader2 size={16} className="animate-spin" />
              <span>加载目标图谱…</span>
            </div>
          ) : (
            <>
              {activeView === 'graph' && snapshot?.goal.id === selectedGoal.id && (
                <GraphCanvas
                  key={snapshot.goal.id}
                  goalId={snapshot.goal.id}
                  viewports={viewports}
                  tasks={tasks}
                  points={points}
                  edges={edges}
                  crossReads={crossReads}
                  liveRunIds={liveRunIds}
                  selectedPointId={selectedPointId}
                  focusedTaskId={focusedTaskId}
                  onSelectPoint={(id, tab) => handleSelectPoint(id, tab)}
                  onOpenCreatePoint={(taskId) =>
                    setCreatePointModal({ open: true, taskId })
                  }
                  onContinuePoint={(point) =>
                    setCreatePointModal({
                      open: true,
                      taskId: point.taskId,
                      continueFromPointId: point.id,
                    })
                  }
                />
              )}

              {activeView === 'inbox' && (
                <InboxView
                  tasks={tasks}
                  points={points}
                  edges={edges}
                  runsByPoint={runsByPoint}
                  onAnswerPoint={handleAnswerPoint}
                  onRunPoint={(pointId, mode) =>
                    handleRunPoint(pointId, { mode })
                  }
                  onRunAllStale={() => handleRunReady(true)}
                  onSelectPoint={(id, tab) => handleSelectPoint(id, tab)}
                  onReturnToGraph={() => setActiveView('graph')}
                />
              )}

              {activeView === 'list' && (
                <ListView
                  tasks={tasks}
                  points={points}
                  edges={edges}
                  runsByPoint={runsByPoint}
                  crossReads={crossReads}
                  liveRunIds={liveRunIds}
                  selectedPointId={selectedPointId}
                  focusedTaskId={focusedTaskId}
                  onSelectPoint={(id, tab) => handleSelectPoint(id, tab)}
                  onRunPoint={(pointId, mode) =>
                    handleRunPoint(pointId, { mode })
                  }
                  onStopPoint={handleStopPoint}
                />
              )}

              {/* Right Point Microscope Drawer — Opens cleanly on selection */}
              {selectedPoint && (
                <PointDrawer
                  point={selectedPoint}
                  goals={goals}
                  tasks={tasks}
                  allPoints={points}
                  edges={edges}
                  runsByPoint={runsByPoint}
                  crossReads={crossReads}
                  liveRunIds={liveRunIds}
                  harnesses={health?.harnesses ?? []}
                  defaultEffort={health?.settings?.defaultEffort ?? 'high'}
                  initialTab={drawerInitialTab}
                  liveEventTick={liveEventTick}
                  liveText={liveText}
                  jumpBackPoint={
                    jumpBackStack[jumpBackStack.length - 1] ?? null
                  }
                  onJumpBack={handleJumpBack}
                  onNavigatePoint={(id, tab, recordBack) =>
                    handleSelectPoint(id, tab, recordBack)
                  }
                  onClose={() => {
                    setSelectedPointId(null);
                    setJumpBackStack([]);
                  }}
                  onUpdatePoint={handleUpdatePoint}
                  onMovePoint={handleMovePoint}
                  onDeletePoint={handleDeletePoint}
                  onAnswerPoint={handleAnswerPoint}
                  onRunPoint={handleRunPoint}
                  onStopPoint={handleStopPoint}
                  onContinuePoint={(point) =>
                    setCreatePointModal({
                      open: true,
                      taskId: point.taskId,
                      continueFromPointId: point.id,
                    })
                  }
                  onForkPoint={handleForkPoint}
                  onCreateEdge={handleCreateEdge}
                  onDeleteEdge={handleDeleteEdge}
                />
              )}
            </>
          )}
        </div>
      </main>

      {/* Modals */}
      <CreatePointModal
        open={createPointModal.open}
        tasks={tasks}
        points={points}
        harnesses={health?.harnesses ?? []}
        defaultEffort={health?.settings?.defaultEffort ?? 'high'}
        defaultTaskId={createPointModal.taskId}
        continueFromPoint={
          createPointModal.continueFromPointId
            ? points.find((p) => p.id === createPointModal.continueFromPointId) ?? null
            : null
        }
        onClose={() => setCreatePointModal({ open: false })}
        onCreate={handleCreatePoint}
      />

      {importMode && (
        <ImportSessionModal
          mode={importMode}
          onModeChange={setImportMode}
          key={JSON.stringify([selectedGoalId, selectedGoal?.remote])}
          goal={selectedGoal}
          tasks={tasks}
          harnesses={health?.harnesses ?? []}
          defaultTaskId={focusedTaskId}
          onClose={() => setImportMode(null)}
          onImport={handleImportNativeSession}
          onCommit={handleCommitGoals}
        />
      )}

      <SettingsModal
        tab={settingsTab}
        onTabChange={setSettingsTab}
        onClose={() => setSettingsTab(null)}
        health={health}
        healthError={healthError}
        refreshingHealth={refreshingHealth}
        onRefreshHealth={handleRefreshHealth}
        goal={selectedGoal ?? null}
        autoSpawnedCount={autoSpawnedCount}
        onUpdateSettings={handleUpdateSettings}
        onUpdateMaxAutoSpawns={(goalId, maxAutoSpawns) =>
          handleUpdateGoal(goalId, { maxAutoSpawns })
        }
      />

      {/* Non-intrusive Hairline Toast Stack */}
      {toasts.length > 0 && (
        <div className="tf-toast-stack" role="status" aria-live="polite">
          {toasts.map((t) => (
            <div key={t.id} className="tf-toast" data-tone={t.tone}>
              <span>{t.message}</span>
              <button
                type="button"
                className="tf-icon-btn"
                style={{ width: 20, height: 20, flexShrink: 0 }}
                onClick={() =>
                  setToasts((prev) => prev.filter((item) => item.id !== t.id))
                }
                aria-label="关闭通知"
              >
                <X size={13} />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function EmptyGoalWorkspace({
  onCreateGoal,
}: {
  onCreateGoal: (data: {
    title: string;
    description?: string;
    cwd?: string;
  }) => Promise<void>;
}) {
  const [title, setTitle] = useState('');
  const [cwd, setCwd] = useState('');
  const [description, setDescription] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [pickError, setPickError] = useState<string | null>(null);

  const handlePick = async () => {
    setPickError(null);
    try {
      const { path } = await pickDirectory(cwd.trim() || undefined);
      if (path) setCwd(path);
    } catch (err) {
      setPickError(getErrorMessage(err));
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || !cwd.trim() || submitting) return;
    setSubmitting(true);
    try {
      await onCreateGoal({
        title: title.trim(),
        cwd: cwd.trim(),
        description: description.trim() || undefined,
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      style={{
        flex: 1,
        overflowY: 'auto',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 24,
      }}
    >
      <form
        onSubmit={handleSubmit}
        style={{
          width: '100%',
          maxWidth: 480,
          padding: 24,
          borderRadius: 'var(--radius-card)',
          border: '1px solid var(--color-border)',
          background: 'var(--color-surface)',
          display: 'flex',
          flexDirection: 'column',
          gap: 14,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <TrifoldLogo size={22} />
          <h2
            style={{
              margin: 0,
              fontSize: 'var(--text-heading)',
              fontWeight: 600,
              letterSpacing: '-0.02em',
            }}
          >
            创建第一个目标
          </h2>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
          <label
            htmlFor="empty-goal-title"
            style={{
              fontSize: 'var(--text-caption)',
              fontWeight: 500,
              color: 'var(--color-body)',
            }}
          >
            目标名称
          </label>
          <input
            id="empty-goal-title"
            className="tf-input"
            placeholder="例如：重构本地索引存储引擎"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            autoFocus
            required
          />
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
          <label
            htmlFor="empty-goal-cwd"
            style={{
              fontSize: 'var(--text-caption)',
              fontWeight: 500,
              color: 'var(--color-body)',
            }}
          >
            工作目录（Agent 会在这里读写文件）
          </label>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <input
              id="empty-goal-cwd"
              className="tf-input tf-mono"
              style={{ fontSize: 'var(--text-caption)', flex: 1, minWidth: 0 }}
              placeholder="/path/to/workspace"
              value={cwd}
              onChange={(e) => setCwd(e.target.value)}
              required
            />
            <button type="button" className="tf-btn" onClick={() => void handlePick()}>
              选择文件夹
            </button>
          </div>
          {pickError && (
            <div role="alert" style={{ fontSize: 'var(--text-caption)', color: 'var(--color-danger)' }}>
              {pickError}
            </div>
          )}
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
          <label
            htmlFor="empty-goal-desc"
            style={{
              fontSize: 'var(--text-caption)',
              fontWeight: 500,
              color: 'var(--color-body)',
            }}
          >
            背景说明（可选）
          </label>
          <textarea
            id="empty-goal-desc"
            className="tf-textarea"
            rows={2}
            placeholder="简述目标边界或最终验收标准"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </div>

        <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 4 }}>
          <button
            type="submit"
            className="tf-btn tf-btn-primary"
            disabled={!title.trim() || !cwd.trim() || submitting}
          >
            {submitting ? (
              <Loader2 size={14} className="animate-spin" />
            ) : (
              <Plus size={14} />
            )}
            <span>创建目标</span>
          </button>
        </div>
      </form>
    </div>
  );
}

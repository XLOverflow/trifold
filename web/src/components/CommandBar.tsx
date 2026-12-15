import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  Circle,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  Sparkles,
  X,
} from 'lucide-react';
import {
  HARNESSES,
  type Edge,
  type Goal,
  type GraphPatchOp,
  type HarnessKind,
  type PlanResult,
  type Point,
} from '../../../shared/types.ts';
import { getHarnessShortName, isActiveHumanGate } from '../lib/layout.ts';

interface CommandBarProps {
  disabled: boolean;
  goal: Goal;
  onToggleAutoAdvance: (autoAdvance: boolean) => Promise<void>;
  defaultHarness: HarnessKind;
  readyCount: number;
  staleCount: number;
  pointsById: Map<string, Point>;
  edges: Edge[];
  previewPlan: PlanResult | null;
  planning: boolean;
  applyingPreview: boolean;
  runningReady: boolean;
  onPlan: (instruction: string, harness: HarnessKind) => Promise<void>;
  onApplyPreview: (plan: PlanResult) => Promise<void>;
  onDismissPreview: () => void;
  onOpenInbox: () => void;
  onOpenCreatePoint: () => void;
  onRunReady: (includeStale: boolean) => Promise<void>;
}

export function CommandBar({
  disabled,
  goal,
  onToggleAutoAdvance,
  defaultHarness,
  readyCount,
  staleCount,
  pointsById,
  edges,
  previewPlan,
  planning,
  applyingPreview,
  runningReady,
  onPlan,
  onApplyPreview,
  onDismissPreview,
  onOpenInbox,
  onOpenCreatePoint,
  onRunReady,
}: CommandBarProps) {
  const [instruction, setInstruction] = useState('');
  const [harness, setHarness] = useState<HarnessKind>(defaultHarness);
  const [harnessTouched, setHarnessTouched] = useState(false);
  const [savingAutoAdvance, setSavingAutoAdvance] = useState(false);

  useEffect(() => {
    if (!harnessTouched) {
      setHarness(defaultHarness);
    }
  }, [defaultHarness, harnessTouched]);

  // Mirrors maybeAutoAdvance on the server: these points pause new automatic starts.
  const blockers = goal.autoAdvance ? [...pointsById.values()] : [];
  const gates = blockers.filter((p) => isActiveHumanGate(p, pointsById, edges)).length;
  const failures = blockers.filter((p) => p.status === 'failed').length;
  const pausedBy = [gates && `${gates} 个点待拍板`, failures && `${failures} 个点执行失败`]
    .filter(Boolean)
    .join('，');

  const canSubmit = !disabled && !planning && instruction.trim().length > 0;

  const handleToggleAutoAdvance = async () => {
    setSavingAutoAdvance(true);
    try {
      await onToggleAutoAdvance(!goal.autoAdvance);
    } catch {
      // App reports the error; keep displaying the server's last confirmed setting.
    } finally {
      setSavingAutoAdvance(false);
    }
  };

  const handlePlan = async () => {
    const text = instruction.trim();
    if (!text || disabled || planning) return;
    await onPlan(text, harness);
  };

  return (
    <div className="tf-commandbar-wrap">
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: 8,
        }}
      >
        {/* Natural Language Steering Bar */}
        <form
          className="tf-command-form"
          onSubmit={(e) => {
            e.preventDefault();
            void handlePlan();
          }}
        >
          <div className="tf-command-input-wrap">
            <Sparkles
              size={14}
              aria-hidden="true"
              style={{
                position: 'absolute',
                left: 10,
                top: '50%',
                transform: 'translateY(-50%)',
                color: 'var(--color-muted)',
                pointerEvents: 'none',
              }}
            />
            <input
              className="tf-input"
              style={{ paddingLeft: 32 }}
              disabled={disabled || planning}
              value={instruction}
              onChange={(e) => setInstruction(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                  e.preventDefault();
                  void handlePlan();
                }
              }}
              placeholder="一句话调整图谱：拆解新点、修改要求、调整前置关系…"
              aria-label="自然语言图谱调度指令"
            />
          </div>

          <select
            className="tf-select tf-mono"
            style={{ width: 92, flexShrink: 0, fontSize: 'var(--text-caption)' }}
            value={harness}
            onChange={(e) => {
              setHarness(e.target.value as HarnessKind);
              setHarnessTouched(true);
            }}
            disabled={disabled || planning}
            aria-label="规划执行器"
          >
            {HARNESSES.map((kind) => (
              <option key={kind} value={kind}>{getHarnessShortName(kind)}</option>
            ))}
          </select>

          <button
            type="submit"
            className="tf-btn tf-btn-primary"
            disabled={!canSubmit}
            title="生成结构化改动预览，确认后再应用到当前图谱"
          >
            {planning ? <Loader2 size={14} className="animate-spin" /> : null}
            <span>生成改动预览</span>
          </button>
        </form>

        {/* Primary Graph Actions */}
        <div className="tf-graph-actions">
          <button
            type="button"
            className="tf-btn"
            disabled={disabled}
            onClick={onOpenCreatePoint}
          >
            <Plus size={14} />
            <span>新建点</span>
          </button>

          <button
            type="button"
            className="tf-btn"
            disabled={disabled || runningReady || readyCount === 0}
            onClick={() => void onRunReady(false)}
            title={
              readyCount === 0
                ? '当前没有前置依赖已完成的就绪点'
                : `并发启动 ${readyCount} 个就绪探索点`
            }
          >
            {runningReady ? (
              <Loader2 size={14} className="animate-spin" />
            ) : (
              <Play size={13} />
            )}
            <span>
              推进就绪点
              {readyCount > 0 ? ` (${readyCount})` : ''}
            </span>
          </button>

          <button
            type="button"
            className={goal.autoAdvance ? 'tf-btn tf-btn-primary' : 'tf-btn'}
            disabled={disabled || savingAutoAdvance || goal.archived}
            aria-pressed={goal.autoAdvance}
            onClick={() => void handleToggleAutoAdvance()}
            title="自动推进就绪点，到达拍板节点或遇到失败时暂停"
          >
            <Circle size={10} fill={goal.autoAdvance ? 'currentColor' : 'none'} aria-hidden="true" />
            <span>自动推进</span>
          </button>

          {staleCount > 0 && (
            <button
              type="button"
              className="tf-btn tf-btn-stale"
              disabled={disabled || runningReady}
              onClick={() => void onRunReady(true)}
              title="包含已过期节点，重算受影响的下游"
            >
              <RefreshCw size={13} />
              <span className="tf-tabular">重算过期点 ({staleCount})</span>
            </button>
          )}
        </div>
      </div>

      {pausedBy && (
        <div
          role="status"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            marginTop: 8,
            fontSize: 'var(--text-caption)',
            color: 'var(--color-stale)',
          }}
        >
          <AlertTriangle size={14} style={{ flexShrink: 0 }} />
          <span>自动推进已暂停：{pausedBy}。处理完才会继续。</span>
          <button type="button" className="tf-btn tf-btn-sm" onClick={onOpenInbox}>
            去处理
          </button>
        </div>
      )}

      {/* Plan Preview Drawer — Appears ONLY when a preview plan exists */}
      {previewPlan && (
        <div
          role="region"
          aria-label="图谱改动预览"
          style={{
            marginTop: 10,
            padding: '12px 14px',
            borderRadius: 'var(--radius-card)',
            border: '1px solid var(--color-border-strong)',
            background: 'var(--color-canvas)',
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'flex-start',
              justifyContent: 'space-between',
              gap: 12,
            }}
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ fontWeight: 600 }}>图谱改动预览</span>
                <span className="tf-badge tf-mono">
                  {getHarnessShortName(previewPlan.plannerHarness)}
                </span>
                <span
                  className="tf-mono tf-tabular"
                  style={{
                    fontSize: 'var(--text-caption)',
                    color: 'var(--color-muted)',
                  }}
                >
                  {previewPlan.ops.length} 项操作
                </span>
              </div>
              {previewPlan.summary && (
                <p
                  style={{
                    margin: 0,
                    color: 'var(--color-body)',
                    lineHeight: 'var(--leading-prose)',
                  }}
                >
                  {previewPlan.summary}
                </p>
              )}
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
              <button
                type="button"
                className="tf-btn tf-btn-sm tf-btn-ghost"
                onClick={onDismissPreview}
                disabled={applyingPreview}
              >
                <X size={14} />
                <span>取消</span>
              </button>
              <button
                type="button"
                className="tf-btn tf-btn-sm tf-btn-primary"
                disabled={applyingPreview || previewPlan.ops.length === 0}
                onClick={async () => {
                  await onApplyPreview(previewPlan);
                  setInstruction('');
                }}
              >
                {applyingPreview ? (
                  <Loader2 size={13} className="animate-spin" />
                ) : (
                  <Check size={13} />
                )}
                <span>应用改动</span>
              </button>
            </div>
          </div>

          {previewPlan.ops.length === 0 ? (
            <div
              style={{
                fontSize: 'var(--text-caption)',
                color: 'var(--color-muted)',
              }}
            >
              该指令未产生需要修改图谱的操作。
            </div>
          ) : (
            <ul
              style={{
                margin: 0,
                padding: 0,
                listStyle: 'none',
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
                maxHeight: 220,
                overflowY: 'auto',
              }}
            >
              {previewPlan.ops.map((op, idx) => (
                <li
                  key={idx}
                  style={{
                    display: 'flex',
                    alignItems: 'baseline',
                    gap: 8,
                    padding: '6px 10px',
                    borderRadius: 'var(--radius-tight)',
                    border: '1px solid var(--color-border)',
                    background: 'var(--color-surface)',
                    fontSize: 'var(--text-caption)',
                  }}
                >
                  <PlanOpSummary op={op} pointsById={pointsById} />
                </li>
              ))}
            </ul>
          )}

          {previewPlan.staledPointIds.length > 0 && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                fontSize: 'var(--text-caption)',
                color: 'var(--color-stale)',
              }}
            >
              <AlertTriangle size={14} style={{ flexShrink: 0 }} />
              <span>
                应用后预计会将 {previewPlan.staledPointIds.length}{' '}
                个下游探索点标记为已过期 (stale)。
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function PlanOpSummary({
  op,
  pointsById,
}: {
  op: GraphPatchOp;
  pointsById: Map<string, Point>;
}) {
  switch (op.op) {
    case 'create_task':
      return (
        <>
          <span className="tf-badge tf-mono">+ 任务</span>
          <span style={{ fontWeight: 500, color: 'var(--color-ink)' }}>
            {op.title}
          </span>
          {op.description && (
            <span className="tf-clamp-1" style={{ color: 'var(--color-muted)' }}>
              {op.description}
            </span>
          )}
        </>
      );

    case 'create_point':
      return (
        <>
          <span className="tf-badge tf-mono">+ 探索点</span>
          <span style={{ fontWeight: 500, color: 'var(--color-ink)' }}>
            {op.title}
          </span>
          {op.harness && (
            <span className="tf-mono" style={{ color: 'var(--color-muted)' }}>
              [{getHarnessShortName(op.harness)}]
            </span>
          )}
          {op.dependsOn && op.dependsOn.length > 0 && (
            <span style={{ color: 'var(--color-muted)' }}>
              前置 {op.dependsOn.length} 项
            </span>
          )}
        </>
      );

    case 'update_point': {
      const target = pointsById.get(op.pointId);
      const changes: string[] = [];
      if (op.title) changes.push(`标题 → ${op.title}`);
      if (op.prompt) changes.push('更新意图与要求');
      if (op.harness) changes.push(`执行器 → ${getHarnessShortName(op.harness)}`);
      if (op.model) changes.push(`模型 → ${op.model}`);
      return (
        <>
          <span className="tf-badge tf-badge-stale tf-mono">~ 更新点</span>
          <span style={{ fontWeight: 500, color: 'var(--color-ink)' }}>
            {target?.title ?? op.pointId}
          </span>
          <span style={{ color: 'var(--color-body)' }}>{changes.join(' · ')}</span>
        </>
      );
    }

    case 'add_edge': {
      const fromTitle = pointsById.get(op.fromPointId)?.title ?? op.fromPointId;
      const toTitle = pointsById.get(op.toPointId)?.title ?? op.toPointId;
      return (
        <>
          <span className="tf-badge tf-mono">→ 关联</span>
          <span style={{ color: 'var(--color-ink)' }}>{fromTitle}</span>
          <ArrowRight size={12} style={{ color: 'var(--color-muted)', flexShrink: 0 }} />
          <span style={{ color: 'var(--color-ink)' }}>{toTitle}</span>
        </>
      );
    }
  }
}

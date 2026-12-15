import { useEffect, useState } from 'react';
import { Loader2, X } from 'lucide-react';
import {
  HARNESSES,
  type HarnessKind,
  type HarnessStatus,
  type Point,
  type ReasoningEffort,
  type Task,
} from '../../../shared/types.ts';
import { getHarnessDisplayName } from '../lib/layout.ts';

interface CreatePointModalProps {
  open: boolean;
  tasks: Task[];
  points: Point[];
  harnesses: HarnessStatus[];
  defaultEffort?: ReasoningEffort;
  defaultTaskId?: string | null;
  onClose: () => void;
  onCreate: (data: {
    taskId?: string;
    newTaskTitle?: string;
    title: string;
    prompt: string;
    harness: HarnessKind;
    model?: string | null;
    dependsOn: string[];
  }) => Promise<void>;
}

const NEW_TASK_OPTION = '__new__';

function deriveTitleFromPrompt(prompt: string): string {
  const firstLine = prompt
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .find(Boolean) ?? '';
  if (firstLine.length <= 80) return firstLine;
  return firstLine.slice(0, 79).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

export function CreatePointModal({
  open,
  tasks,
  points,
  harnesses,
  defaultEffort = 'high',
  defaultTaskId,
  onClose,
  onCreate,
}: CreatePointModalProps) {
  const [taskId, setTaskId] = useState('');
  const [newTaskTitle, setNewTaskTitle] = useState('默认任务');
  const [title, setTitle] = useState('');
  const [prompt, setPrompt] = useState('');
  const [harness, setHarness] = useState<HarnessKind>('codex');
  const [model, setModel] = useState<string>('');
  const [dependsOn, setDependsOn] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    if (defaultTaskId && tasks.some((t) => t.id === defaultTaskId)) {
      setTaskId(defaultTaskId);
      setNewTaskTitle('');
    } else if (tasks[0]) {
      setTaskId(tasks[0].id);
      setNewTaskTitle('');
    } else {
      setTaskId(NEW_TASK_OPTION);
      setNewTaskTitle('默认任务');
    }
    setTitle('');
    setPrompt('');
    setModel('');
    setDependsOn([]);
  }, [open, defaultTaskId, tasks]);

  if (!open) return null;

  const creatingNewTask = tasks.length === 0 || taskId === NEW_TASK_OPTION;
  const harnessInfo = harnesses.find((h) => h.kind === harness);
  const availableModels = harnessInfo?.models ?? [];

  const toggleDep = (id: string) => {
    setDependsOn((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  const trimmedTitle = title.trim();
  const trimmedPrompt = prompt.trim();
  const hasBrief = Boolean(trimmedTitle || trimmedPrompt);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!hasBrief || submitting) return;
    if (creatingNewTask && !newTaskTitle.trim()) return;
    const finalTitle = trimmedTitle || deriveTitleFromPrompt(trimmedPrompt);
    const finalPrompt = trimmedPrompt || finalTitle;
    setSubmitting(true);
    try {
      await onCreate({
        taskId: creatingNewTask ? undefined : taskId || undefined,
        newTaskTitle: creatingNewTask ? newTaskTitle.trim() : undefined,
        title: finalTitle,
        prompt: finalPrompt,
        harness,
        model: model || null,
        dependsOn,
      });
      onClose();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="tf-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="新建探索点"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <form className="tf-modal" onSubmit={handleSubmit}>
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
            新建探索点
          </h2>
          <button
            type="button"
            className="tf-icon-btn"
            onClick={onClose}
            aria-label="关闭窗口"
          >
            <X size={16} />
          </button>
        </div>

        {/* Form Body */}
        <div
          style={{
            flex: 1,
            overflowY: 'auto',
            padding: '16px 18px',
            display: 'flex',
            flexDirection: 'column',
            gap: 14,
          }}
        >
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <label
                htmlFor="cp-task"
                style={{ fontSize: 'var(--text-caption)', color: 'var(--color-body)', fontWeight: 500 }}
              >
                所属任务
              </label>
              {tasks.length > 0 ? (
                <>
                  <select
                    id="cp-task"
                    className="tf-select"
                    value={taskId}
                    onChange={(e) => setTaskId(e.target.value)}
                  >
                    {tasks.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.title}
                      </option>
                    ))}
                    <option value={NEW_TASK_OPTION}>+ 新建任务…</option>
                  </select>
                  {creatingNewTask && (
                    <input
                      className="tf-input"
                      value={newTaskTitle}
                      onChange={(e) => setNewTaskTitle(e.target.value)}
                      placeholder="新任务名称（必填）"
                      aria-label="新任务名称"
                      autoFocus
                      required
                    />
                  )}
                </>
              ) : (
                <input
                  id="cp-task"
                  className="tf-input"
                  value={newTaskTitle}
                  onChange={(e) => setNewTaskTitle(e.target.value)}
                  placeholder="新建任务名称"
                  required
                />
              )}
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <label
                htmlFor="cp-harness"
                style={{ fontSize: 'var(--text-caption)', color: 'var(--color-body)', fontWeight: 500 }}
              >
                执行器与模型
              </label>
              <div style={{ display: 'flex', gap: 6 }}>
                <select
                  id="cp-harness"
                  className="tf-select"
                  style={{ width: 112 }}
                  value={harness}
                  onChange={(e) => {
                    setHarness(e.target.value as HarnessKind);
                    setModel('');
                  }}
                >
                  {HARNESSES.map((kind) => (
                    <option key={kind} value={kind}>{getHarnessDisplayName(kind)}</option>
                  ))}
                </select>
                <select
                  className="tf-select tf-mono"
                  style={{ flex: 1, fontSize: 'var(--text-caption)' }}
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  aria-label="模型"
                >
                  <option value="">
                    默认 ({defaultEffort}
                    {harnessInfo?.defaultModel
                      ? ` · ${harnessInfo.defaultModel}`
                      : ''}
                    )
                  </option>
                  {availableModels.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
            <label
              htmlFor="cp-title"
              style={{ fontSize: 'var(--text-caption)', color: 'var(--color-body)', fontWeight: 500 }}
            >
              标题
            </label>
            <input
              id="cp-title"
              className="tf-input"
              placeholder="简明标题（留空则自动取意图首行）"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              autoFocus
            />
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
            <label
              htmlFor="cp-prompt"
              style={{ fontSize: 'var(--text-caption)', color: 'var(--color-body)', fontWeight: 500 }}
            >
              意图与要求
            </label>
            <textarea
              id="cp-prompt"
              className="tf-textarea"
              rows={4}
              placeholder="补充背景、约束与产出要求（留空则直接沿用标题）"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
            />
          </div>

          {/* Upstream Dependencies */}
          {points.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span
                style={{
                  fontSize: 'var(--text-caption)',
                  color: 'var(--color-body)',
                  fontWeight: 500,
                }}
              >
                前置节点（可选）
              </span>
              <div
                style={{
                  maxHeight: 148,
                  overflowY: 'auto',
                  border: '1px solid var(--color-border)',
                  borderRadius: 'var(--radius-tight)',
                  padding: 6,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 2,
                }}
              >
                {points.map((p) => {
                  const checked = dependsOn.includes(p.id);
                  const taskName =
                    tasks.find((t) => t.id === p.taskId)?.title ?? '';
                  return (
                    <label
                      key={p.id}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 8,
                        padding: '5px 8px',
                        borderRadius: 4,
                        cursor: 'pointer',
                        background: checked
                          ? 'var(--color-surface-soft)'
                          : 'transparent',
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleDep(p.id)}
                      />
                      <span className="tf-clamp-1" style={{ flex: 1 }}>
                        {p.title}
                      </span>
                      {taskName && (
                        <span
                          style={{
                            fontSize: 'var(--text-caption)',
                            color: 'var(--color-muted)',
                            flexShrink: 0,
                          }}
                        >
                          {taskName}
                        </span>
                      )}
                    </label>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div
          style={{
            padding: '12px 18px',
            borderTop: '1px solid var(--color-border)',
            display: 'flex',
            justifyContent: 'flex-end',
            gap: 8,
          }}
        >
          <button
            type="button"
            className="tf-btn tf-btn-ghost"
            onClick={onClose}
            disabled={submitting}
          >
            取消
          </button>
          <button
            type="submit"
            className="tf-btn tf-btn-primary"
            disabled={!hasBrief || (creatingNewTask && !newTaskTitle.trim()) || submitting}
          >
            {submitting ? <Loader2 size={14} className="animate-spin" /> : null}
            <span>创建探索点</span>
          </button>
        </div>
      </form>
    </div>
  );
}

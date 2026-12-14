import { useCallback, useEffect, useState } from 'react';
import { Download, Loader2, RefreshCw, X } from 'lucide-react';
import type {
  HarnessKind,
  NativeSessionSummary,
  Task,
} from '../../../shared/types.ts';
import {
  fetchNativeSessions,
  formatBytes,
  formatRelativeTime,
  getErrorMessage,
} from '../lib/api.ts';
import { getHarnessShortName } from '../lib/layout.ts';

interface ImportSessionModalProps {
  open: boolean;
  tasks: Task[];
  defaultTaskId?: string | null;
  onClose: () => void;
  onImport: (data: {
    taskId?: string;
    newTaskTitle?: string;
    harness: HarnessKind;
    sessionId: string;
    path: string;
    title?: string;
  }) => Promise<void>;
}

export function ImportSessionModal({
  open,
  tasks,
  defaultTaskId,
  onClose,
  onImport,
}: ImportSessionModalProps) {
  const [filterHarness, setFilterHarness] = useState<'all' | HarnessKind>('all');
  const [sessions, setSessions] = useState<NativeSessionSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedTaskId, setSelectedTaskId] = useState<string>('');
  const [newTaskTitle, setNewTaskTitle] = useState('导入的原生会话');
  const [importingId, setImportingId] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    if (defaultTaskId && tasks.some((t) => t.id === defaultTaskId)) {
      setSelectedTaskId(defaultTaskId);
    } else if (tasks[0]) {
      setSelectedTaskId(tasks[0].id);
    } else {
      setSelectedTaskId('');
    }
  }, [open, defaultTaskId, tasks]);

  const loadSessions = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchNativeSessions({
        harness: filterHarness,
        limit: 30,
      });
      setSessions(res.sessions);
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [filterHarness]);

  useEffect(() => {
    if (!open) return;
    void loadSessions();
  }, [open, loadSessions]);

  if (!open) return null;

  const handleImportRow = async (s: NativeSessionSummary) => {
    if (importingId) return;
    setImportingId(s.sessionId);
    try {
      await onImport({
        taskId: selectedTaskId || undefined,
        newTaskTitle: !selectedTaskId
          ? newTaskTitle.trim() || '导入的原生会话'
          : undefined,
        harness: s.harness,
        sessionId: s.sessionId,
        path: s.path,
        title: s.title,
      });
      onClose();
    } finally {
      setImportingId(null);
    }
  };

  return (
    <div
      className="tf-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="导入本机 Codex / AGY 原生 Session"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="tf-modal" style={{ maxWidth: 660 }}>
        {/* Header */}
        <div
          style={{
            padding: '14px 18px',
            borderBottom: '1px solid var(--color-border)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
          }}
        >
          <h2 style={{ margin: 0, fontSize: 'var(--text-lead)', fontWeight: 600 }}>
            导入本机原生 Session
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

        {/* Target Task + Harness Filter Bar */}
        <div
          style={{
            padding: '12px 18px',
            borderBottom: '1px solid var(--color-border)',
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            background: 'var(--color-canvas)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <div className="tf-segmented" role="tablist" aria-label="按执行器筛选">
              {(['all', 'codex', 'agy'] as const).map((h) => (
                <button
                  key={h}
                  type="button"
                  role="tab"
                  aria-selected={filterHarness === h}
                  className="tf-segmented-item"
                  data-active={filterHarness === h ? 'true' : 'false'}
                  onClick={() => setFilterHarness(h)}
                >
                  {h === 'all' ? '全部' : getHarnessShortName(h)}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="tf-icon-btn"
              onClick={() => void loadSessions()}
              disabled={loading}
              aria-label="刷新本地会话列表"
              title="刷新"
            >
              <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
            </button>
          </div>

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              minWidth: 220,
            }}
          >
            <label
              htmlFor="import-target-task"
              style={{
                fontSize: 'var(--text-caption)',
                color: 'var(--color-muted)',
                whiteSpace: 'nowrap',
              }}
            >
              导入到任务
            </label>
            {tasks.length > 0 ? (
              <select
                id="import-target-task"
                className="tf-select"
                style={{ width: 180 }}
                value={selectedTaskId}
                onChange={(e) => setSelectedTaskId(e.target.value)}
              >
                {tasks.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.title}
                  </option>
                ))}
              </select>
            ) : (
              <input
                id="import-target-task"
                className="tf-input"
                style={{ width: 180 }}
                value={newTaskTitle}
                onChange={(e) => setNewTaskTitle(e.target.value)}
                placeholder="自动新建任务名称"
              />
            )}
          </div>
        </div>

        {/* Session List */}
        <div
          style={{
            flex: 1,
            minHeight: 240,
            overflowY: 'auto',
            padding: '12px 18px',
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
          }}
        >
          {error && (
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
              读取本地 Session 失败：{error}
            </div>
          )}

          {loading ? (
            <div
              style={{
                padding: '36px 0',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 8,
                color: 'var(--color-muted)',
              }}
            >
              <Loader2 size={16} className="animate-spin" />
              <span>正在扫描本地 Codex / AGY 会话…</span>
            </div>
          ) : sessions.length === 0 ? (
            <div
              style={{
                padding: '36px 0',
                textAlign: 'center',
                color: 'var(--color-muted)',
              }}
            >
              未发现可导入的本地原生会话。
            </div>
          ) : (
            sessions.map((s) => {
              const busy = importingId === s.sessionId;
              return (
                <div
                  key={`${s.harness}:${s.sessionId}`}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 12,
                    padding: '10px 12px',
                    borderRadius: 'var(--radius-tight)',
                    border: '1px solid var(--color-border)',
                    background: 'var(--color-surface)',
                  }}
                >
                  <div
                    style={{
                      minWidth: 0,
                      flex: 1,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 4,
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span className="tf-badge tf-mono">
                        {getHarnessShortName(s.harness)}
                      </span>
                      <span
                        className="tf-clamp-1"
                        style={{ fontWeight: 500, color: 'var(--color-ink)' }}
                      >
                        {s.title || s.sessionId}
                      </span>
                    </div>
                    <div
                      className="tf-mono"
                      style={{
                        display: 'flex',
                        flexWrap: 'wrap',
                        alignItems: 'center',
                        gap: 10,
                        fontSize: 'var(--text-caption)',
                        color: 'var(--color-muted)',
                      }}
                    >
                      <span>{s.sessionId.slice(0, 14)}</span>
                      <span>{formatRelativeTime(s.updatedAt)}</span>
                      {s.sizeBytes !== undefined && (
                        <span>{formatBytes(s.sizeBytes)}</span>
                      )}
                      {s.cwd && (
                        <span className="tf-clamp-1" title={s.cwd}>
                          {s.cwd}
                        </span>
                      )}
                    </div>
                  </div>

                  <button
                    type="button"
                    className="tf-btn tf-btn-sm"
                    disabled={importingId !== null}
                    onClick={() => void handleImportRow(s)}
                  >
                    {busy ? (
                      <Loader2 size={13} className="animate-spin" />
                    ) : (
                      <Download size={13} />
                    )}
                    <span>{busy ? '导入中…' : '导入'}</span>
                  </button>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}

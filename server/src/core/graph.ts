import type { StoreLike } from '../../../shared/interfaces.ts';
import type { Edge, GraphPatchOp, HarnessKind, Point } from '../../../shared/types.ts';

export class EdgeConflictError extends Error {}

function* downstream(edges: Edge[], start: string): Generator<string> {
  const children = new Map<string, string[]>();
  for (const { fromPointId, toPointId } of edges) {
    const list = children.get(fromPointId);
    if (list) list.push(toPointId);
    else children.set(fromPointId, [toPointId]);
  }
  const seen = new Set([start]);
  const queue = [start];
  for (let i = 0; i < queue.length; i++) {
    for (const child of children.get(queue[i]) ?? []) {
      if (seen.has(child)) continue;
      seen.add(child);
      queue.push(child);
      yield child;
    }
  }
}

export function wouldCreateCycle(edges: Edge[], fromPointId: string, toPointId: string): boolean {
  if (fromPointId === toPointId) return true;
  for (const id of downstream(edges, toPointId)) {
    if (id === fromPointId) return true;
  }
  return false;
}

export function getDownstreamPointIds(edges: Edge[], startPointId: string): string[] {
  return [...downstream(edges, startPointId)];
}

export interface TransactionalStore extends StoreLike {
  transaction<T>(work: () => T): T;
}

function atomic<T>(store: StoreLike & Partial<TransactionalStore>, work: () => T): T {
  return store.transaction ? store.transaction(work) : work();
}

function requirePoint(store: StoreLike, id: string): Point {
  const point = store.getPoint(id);
  if (!point) throw new Error(`Point not found: ${id}`);
  return point;
}

function markStale(store: StoreLike, points: Point[], reason: string): string[] {
  const changed: string[] = [];
  for (const point of points) {
    if (point.status !== 'done' && point.status !== 'needs_human') continue;
    store.updatePoint(point.id, { status: 'stale', staleReason: reason });
    changed.push(point.id);
  }
  return changed;
}

export function propagateStale(store: StoreLike, sourcePointId: string, reason: string): string[] {
  return atomic(store, () => {
    const source = requirePoint(store, sourcePointId);
    const ids = getDownstreamPointIds(store.listEdges(source.goalId), sourcePointId);
    return markStale(store, ids.map(id => requirePoint(store, id)), reason);
  });
}

export function propagateGoalStale(store: StoreLike, goalId: string, reason: string): string[] {
  return atomic(store, () => markStale(store, store.listPoints(goalId), reason));
}

export function getReadyPoints(points: Point[], edges: Edge[], includeStale = false): Point[] {
  const done = new Set(points.filter(p => p.status === 'done').map(p => p.id));
  const blocked = new Set<string>();
  for (const edge of edges) {
    if (!done.has(edge.fromPointId)) blocked.add(edge.toPointId);
  }
  return points.filter(p => !blocked.has(p.id) &&
    (p.status === 'pending' || (includeStale && p.status === 'stale')));
}

export function forkPoint(
  store: StoreLike,
  sourcePointId: string,
  overrides: { title?: string; prompt?: string; harness?: HarnessKind; model?: string | null } = {},
): { point: Point; edges: Edge[] } {
  return atomic(store, () => {
    const source = requirePoint(store, sourcePointId);
    const { goalId, taskId } = source;
    const dependsOn = store.listEdges(goalId).filter(e => e.toPointId === sourcePointId).map(e => e.fromPointId);
    return store.createPoint({
      goalId, taskId, dependsOn, lockedByHuman: source.lockedByHuman,
      title: overrides.title ?? `${source.title} (alternative)`,
      prompt: overrides.prompt ?? source.prompt, harness: overrides.harness ?? source.harness,
      model: overrides.model === undefined ? source.model : overrides.model,
    });
  });
}

export const graphPatchFields: Record<GraphPatchOp['op'], { required: string[]; optional: string[] }> = {
  create_task: { required: ['title'], optional: ['tempId', 'description'] },
  create_point: { required: ['taskId', 'title', 'prompt'], optional: ['tempId', 'harness', 'model', 'dependsOn'] },
  update_point: { required: ['pointId'], optional: ['title', 'prompt', 'harness', 'model'] },
  add_edge: { required: ['fromPointId', 'toPointId'], optional: [] },
};

export function isGraphPatchOp(value: unknown): value is GraphPatchOp {
  if (!value || typeof value !== 'object' || !('op' in value) || typeof value.op !== 'string' ||
      !Object.hasOwn(graphPatchFields, value.op)) return false;
  const { required, optional } = graphPatchFields[value.op as GraphPatchOp['op']];
  if (!required.every(key => Object.hasOwn(value, key))) return false;
  return Object.entries(value).every(([key, field]) => {
    if (key === 'op') return true;
    if (!required.includes(key) && !optional.includes(key)) return false;
    if (key === 'dependsOn') {
      return Array.isArray(field) && field.every(v => typeof v === 'string' && v.trim());
    }
    if (typeof field !== 'string') return false;
    if (key === 'harness') return field === 'codex' || field === 'agy';
    return Boolean(field.trim()) || key === 'description';
  });
}

export function applyGraphPatch(store: TransactionalStore, goalId: string, ops: GraphPatchOp[], reason = 'Graph updated'): {
  createdTaskIds: string[]; createdPointIds: string[]; staledPointIds: string[];
} {
  return store.transaction(() => {
    if (!store.getGoal(goalId)) throw new Error(`Goal not found: ${goalId}`);
    const createdTaskIds: string[] = [];
    const createdPointIds: string[] = [];
    const staled = new Set<string>();
    const tempIds = new Map<string, string>();
    const resolve = (id: string) => tempIds.get(id) ?? id;
    function register(tempId: string | undefined, id: string) {
      if (!tempId) return;
      if (tempIds.has(tempId)) throw new Error(`Duplicate tempId: ${tempId}`);
      tempIds.set(tempId, id);
    }

    for (const op of ops) {
      switch (op.op) {
        case 'create_task': {
          const task = store.createTask({ goalId, title: op.title, description: op.description });
          createdTaskIds.push(task.id);
          register(op.tempId, task.id);
          break;
        }
        case 'create_point': {
          const { point } = store.createPoint({
            goalId, taskId: resolve(op.taskId), title: op.title, prompt: op.prompt,
            harness: op.harness, model: op.model, dependsOn: op.dependsOn?.map(resolve),
          });
          createdPointIds.push(point.id);
          register(op.tempId, point.id);
          break;
        }
        case 'add_edge': {
          store.createEdge({ goalId, fromPointId: resolve(op.fromPointId), toPointId: resolve(op.toPointId) });
          break;
        }
        case 'update_point': {
          const point = requirePoint(store, resolve(op.pointId));
          if (point.goalId !== goalId) throw new Error('Point does not belong to this goal');
          const title = point.lockedByHuman ? undefined : op.title;
          const prompt = point.lockedByHuman ? undefined : op.prompt;
          const changed = (prompt !== undefined && prompt !== point.prompt) ||
            (op.harness !== undefined && op.harness !== point.harness) ||
            (op.model !== undefined && op.model !== point.model);
          if (!changed && (title === undefined || title === point.title)) break;
          const invalidate = changed && point.status === 'done';
          store.updatePoint(point.id, {
            title, prompt, harness: op.harness, model: op.model,
            bumpVersion: changed, ...(invalidate && { status: 'stale', staleReason: reason }),
          });
          if (invalidate) staled.add(point.id);
          if (changed) {
            for (const id of propagateStale(store, point.id, reason)) staled.add(id);
          }
          break;
        }
        default:
          throw new Error('Unsupported graph operation');
      }
    }
    return { createdTaskIds, createdPointIds, staledPointIds: [...staled] };
  });
}

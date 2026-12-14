import {
  appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readSync,
} from 'node:fs';
import type { ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { EventBusLike } from '../../../shared/interfaces.ts';
import type { SessionEvent, SessionView, TrifoldSseEvent } from '../../../shared/types.ts';

const signals = new Set<SessionEvent['kind']>(['tool_call', 'cross_read', 'graph_op', 'message', 'error', 'usage']);

function parseEvent(line: string): SessionEvent | null {
  if (!line) return null;
  try {
    const event = JSON.parse(line);
    if (Number.isSafeInteger(event?.index) && event.index >= 0 &&
        typeof event.kind === 'string' && typeof event.timestamp === 'string' &&
        typeof event.title === 'string' && typeof event.text === 'string' &&
        (event.toolName == null || typeof event.toolName === 'string')) return event;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  return null;
}

function openSession(path: string): number | null {
  try {
    return openSync(path, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function* sessionEvents(path: string): Generator<SessionEvent> {
  const fd = openSession(path);
  if (fd === null) return;
  try {
    const buffer = Buffer.alloc(64 * 1024);
    const decoder = new TextDecoder();
    let pending = '';
    for (;;) {
      const bytes = readSync(fd, buffer);
      if (!bytes) break;
      const lines = decoder.decode(buffer.subarray(0, bytes), { stream: true }).split('\n');
      lines[0] = pending + lines[0];
      pending = lines.pop()!;
      for (const line of lines) {
        const event = parseEvent(line);
        if (event) yield event;
      }
    }
    const last = parseEvent(pending + decoder.decode());
    if (last) yield last;
  } finally {
    closeSync(fd);
  }
}

// Scan only the tail in the normal case. A torn record must not consume an index
// or become the prefix of the next valid JSON line.
function sessionTail(path: string): { next: number; separator: string } {
  const fd = openSession(path);
  if (fd === null) return { next: 0, separator: '' };
  try {
    const size = fstatSync(fd).size;
    for (let length = 4096; ; length *= 2) {
      const start = Math.max(0, size - length);
      const buffer = Buffer.alloc(size - start);
      const bytes = readSync(fd, buffer, 0, buffer.length, start);
      const tail = buffer.toString('utf8', 0, bytes);
      const separator = tail && !tail.endsWith('\n') ? '\n' : '';
      const lines = tail.split('\n');
      for (let i = lines.length - 1; i >= (start ? 1 : 0); i--) {
        const event = parseEvent(lines[i]);
        if (event) return { next: event.index + 1, separator };
      }
      if (!start) return { next: 0, separator };
    }
  } finally {
    closeSync(fd);
  }
}

export class TrifoldEventBus implements EventBusLike {
  private readonly subscribers = new Set<{
    goalId: string | null; res: ServerResponse; unsubscribe: () => void;
  }>();
  private heartbeat?: NodeJS.Timeout;

  subscribe(goalId: string | null, res: ServerResponse): () => void {
    const unsubscribe = () => {
      this.subscribers.delete(subscriber);
      res.off('close', unsubscribe);
      res.off('error', unsubscribe);
      res.off('finish', unsubscribe);
      if (!this.subscribers.size) {
        clearInterval(this.heartbeat);
        this.heartbeat = undefined;
      }
    };
    const subscriber = { goalId, res, unsubscribe };
    this.subscribers.add(subscriber);
    res.once('close', unsubscribe);
    res.once('error', unsubscribe);
    res.once('finish', unsubscribe);
    this.heartbeat ??= setInterval(() => this.publish({ type: 'heartbeat' }), 15000).unref();
    return unsubscribe;
  }

  publish(event: Omit<TrifoldSseEvent, 'timestamp'> & { timestamp?: string }): void {
    const frame = 'data: ' + JSON.stringify({ ...event, timestamp: event.timestamp ?? new Date().toISOString() }) + '\n\n';
    for (const { goalId, res, unsubscribe } of this.subscribers) {
      if (goalId && event.goalId && event.goalId !== goalId) continue;
      if (res.destroyed || res.writableEnded) {
        unsubscribe();
        continue;
      }
      try {
        res.write(frame);
      } catch {
        unsubscribe();
      }
    }
  }

  appendSessionEvent(eventsPath: string, event: Omit<SessionEvent, 'index'>): SessionEvent {
    const dir = dirname(eventsPath);
    mkdirSync(dir, { recursive: true });
    // O_APPEND alone doesn't serialize index allocation across workers. SQLite's
    // file lock is released even on process death; the JSONL remains authoritative.
    const lock = new DatabaseSync(join(dir, '.events-lock.sqlite'), { timeout: 5000 });
    try {
      lock.exec('BEGIN IMMEDIATE');
      const { next, separator } = sessionTail(eventsPath);
      const record = { ...event, index: next };
      appendFileSync(eventsPath, separator + JSON.stringify(record) + '\n');
      return record;
    } finally {
      lock.close();
    }
  }

  readSessionEvents(eventsPath: string): SessionEvent[] {
    return [...sessionEvents(eventsPath)];
  }

  buildSessionView(args: Parameters<EventBusLike['buildSessionView']>[0]): SessionView {
    const { point, run, level, crossReads } = args;
    const { id: pointId, title, status, harness, version, lockedByHuman, conclusion, pendingQuestion, staleReason } = point;
    const from = Math.max(0, Math.trunc(args.from ?? 0));
    const limit = Math.max(0, Math.trunc(args.limit ?? 30));
    const view: SessionView = {
      level, pointId, runId: run?.id ?? null, harness: run?.harness ?? harness,
      nativeSessionId: run?.nativeSessionId ?? point.nativeSessionId,
      nativeSessionPath: run?.nativeSessionPath ?? point.nativeSessionPath,
      card: { pointId, title, status, harness, version, lockedByHuman, conclusion, pendingQuestion, staleReason,
        nativeSessionId: point.nativeSessionId, crossReads },
      totalEvents: 0, from, limit, events: [],
    };
    if (!run) return view;
    if (level === 'card') {
      view.totalEvents = sessionTail(run.eventsPath).next;
      return view;
    }
    const query = args.query?.toLowerCase();
    for (const event of sessionEvents(run.eventsPath)) {
      if (level === 'index' && !signals.has(event.kind)) continue;
      if (query && ![event.title, event.text, event.toolName].some(field => field?.toLowerCase().includes(query))) continue;
      const position = view.totalEvents++;
      if (position < from || position >= from + limit) continue;
      if (level === 'index') {
        delete event.raw;
        event.text = event.text.slice(0, 220);
      }
      view.events.push(event);
    }
    return view;
  }
}

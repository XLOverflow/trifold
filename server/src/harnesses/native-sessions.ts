import { closeSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, sep } from 'node:path';
import type { HarnessKind, NativeSessionSummary } from '../../../shared/types.ts';
import { isCodexContext } from './parsers.ts';

const codexRoot = () => join(homedir(), '.codex/sessions');
const brainRoot = () => join(homedir(), '.gemini/antigravity/brain');
const cliRoot = () => join(homedir(), '.gemini/antigravity-cli/conversations');

function names(dir: string): string[] {
  try { return readdirSync(dir); }
  catch { return []; }
}

function* rollouts(dir = codexRoot(), depth = 0): Generator<string> {
  for (const name of names(dir).sort().reverse()) {
    if (depth < 3) {
      if (/^\d+$/.test(name)) yield* rollouts(join(dir, name), depth + 1);
    } else if (name.startsWith('rollout-') && name.endsWith('.jsonl')) {
      yield join(dir, name);
    }
  }
}

function safeFile(root: string, path: string) {
  try {
    return lstatSync(path).isFile() && realpathSync(path).startsWith(realpathSync(root) + sep);
  } catch { return false; }
}

export function findCodexSessionFile(threadId: string): string | null {
  if (!/^[\w-]+$/.test(threadId)) return null;
  for (const path of rollouts()) {
    if (path.endsWith(`-${threadId}.jsonl`) && safeFile(codexRoot(), path)) return path;
  }
  return null;
}

export function findAgySessionFile(id: string): string | null {
  if (!/^[\w-]+$/.test(id)) return null;
  const dir = join(brainRoot(), id);
  for (const relative of ['.system_generated/logs/transcript.jsonl', 'transcript.jsonl']) {
    const path = join(dir, relative);
    if (safeFile(brainRoot(), path)) return path;
  }
  const db = join(cliRoot(), id + '.db');
  return safeFile(cliRoot(), db) ? db : null;
}

function readHeader(summary: NativeSessionSummary) {
  const fd = openSync(summary.path, 'r');
  try {
    const buf = Buffer.allocUnsafe(Math.min(summary.sizeBytes!, 256 * 1024));
    const bytes = readSync(fd, buf);
    for (const line of buf.toString('utf8', 0, bytes).split('\n', 15)) {
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      const p = row?.payload;
      if (row?.type === 'session_meta') {
        if (typeof p?.cwd === 'string') summary.cwd = p.cwd;
        const id = p?.id ?? p?.session_id;
        if (typeof id === 'string' && summary.path.endsWith(`-${id}.jsonl`)) summary.sessionId = id;
      }
      const content = row?.type === 'USER_INPUT' ? row.content
        : p?.type === 'user_message' ? p.message : p?.role === 'user' ? p.content : null;
      const title = Array.isArray(content) ? content.find(part => part?.text)?.text : content;
      if (typeof title !== 'string' || !title.trim() || (summary.harness === 'codex' && isCodexContext(title))) continue;
      summary.title = title
        .replace(/<\/?USER_REQUEST>/gi, '')
        .trim()
        .replace(/\s+/g, ' ')
        .slice(0, 120);
      break;
    }
  } finally { closeSync(fd); }
}

export async function listNativeSessions({ harness = 'all', limit = 20 }: {
  harness?: 'all' | HarnessKind; limit?: number;
} = {}): Promise<NativeSessionSummary[]> {
  const count = Math.min(100, Math.max(0, Math.floor(limit)));
  if (!count) return [];
  // Leave time for reading headers even on machines with thousands of conversations.
  const deadline = performance.now() + 180;
  const sessions: NativeSessionSummary[] = [];
  function add(harness: HarnessKind, sessionId: string, path: string) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile()) return;
    sessions.push({ harness, sessionId, path, updatedAt: stat.mtime.toISOString(), sizeBytes: stat.size,
      title: `${harness === 'codex' ? 'Codex' : 'Antigravity'} · ${sessionId}${path.endsWith('.db') ? ' (metadata only)' : ''}` });
  }

  if (harness !== 'agy') {
    let scanned = 0;
    for (const path of rollouts()) {
      if (++scanned > Math.max(count * 3, 200) || performance.now() >= deadline) break;
      if (!safeFile(codexRoot(), path)) continue;
      const id = basename(path, '.jsonl').replace(/^rollout-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-/, '');
      add('codex', id, path);
    }
  }
  if (harness !== 'codex') {
    const ids = new Set([...names(brainRoot()), ...names(cliRoot()).filter(n => n.endsWith('.db')).map(n => n.slice(0, -3))]);
    for (const id of ids) {
      if (performance.now() >= deadline) break;
      const path = findAgySessionFile(id);
      if (path) add('agy', id, path);
    }
  }
  const newest = sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, count);
  for (const summary of newest) {
    if (!summary.path.endsWith('.db')) {
      try { readHeader(summary); } catch { /* A live session can disappear during a scan. */ }
    }
  }
  return newest;
}

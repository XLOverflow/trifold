import { execFile } from 'node:child_process';
import { globSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import type { GoalRemoteConfig, SshHostEntry, SshTestResult } from '../../../shared/types.ts';

export class InvalidRemoteConfigError extends Error {}

const SSH_TARGET_RE = /^[A-Za-z0-9][A-Za-z0-9._@:[\]/-]*$/;
const MAX_SSH_TARGET_LEN = 255;
const MAX_REMOTE_CWD_LEN = 1024;
const DEFAULT_SSH_TIMEOUT_MS = 8_000;

function sshPath(): string {
  const dirs = [
    ...(process.env.PATH ?? '').split(delimiter),
    '/usr/bin',
    '/bin',
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ].filter(Boolean);
  return [...new Set(dirs)].join(delimiter);
}

export function normalizeGoalRemote(input: unknown): GoalRemoteConfig | null {
  if (input === null || input === undefined) return null;
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new InvalidRemoteConfigError('remote must be an object with sshTarget and remoteCwd, or null');
  }
  const obj = input as Record<string, unknown>;
  const sshTarget = typeof obj.sshTarget === 'string' ? obj.sshTarget.trim() : '';
  const remoteCwd = typeof obj.remoteCwd === 'string' ? obj.remoteCwd.trim() : '';

  if (!sshTarget) {
    throw new InvalidRemoteConfigError('remote.sshTarget is required');
  }
  if (sshTarget.length > MAX_SSH_TARGET_LEN || !SSH_TARGET_RE.test(sshTarget)) {
    throw new InvalidRemoteConfigError(
      'remote.sshTarget must be an SSH host alias or user@host without spaces, shell metacharacters, or leading "-"',
    );
  }
  if (!remoteCwd) {
    throw new InvalidRemoteConfigError('remote.remoteCwd is required');
  }
  if (remoteCwd.length > MAX_REMOTE_CWD_LEN || /[\0\r\n]/.test(remoteCwd)) {
    throw new InvalidRemoteConfigError('remote.remoteCwd must be a single-line path up to 1024 characters');
  }
  return { sshTarget, remoteCwd };
}

export function sameGoalRemote(
  a: GoalRemoteConfig | null | undefined,
  b: GoalRemoteConfig | null | undefined,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.sshTarget === b.sshTarget && a.remoteCwd === b.remoteCwd;
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Build a POSIX-safe `cd` command while preserving leading `~` expansion on the remote host. */
export function formatRemoteCd(remoteCwd: string): string {
  if (remoteCwd === '~') return 'cd -- ~';
  if (remoteCwd.startsWith('~/')) return `cd -- ~/${shellSingleQuote(remoteCwd.slice(2))}`;
  return `cd -- ${shellSingleQuote(remoteCwd)}`;
}

function formatSshFailure(remote: GoalRemoteConfig, err: unknown, stderr: string): string {
  const detail = stderr.trim().split('\n').map((l) => l.trim()).filter(Boolean).slice(-2).join(' | ');
  const e = err as { code?: unknown; killed?: boolean; signal?: string; message?: string };
  if (e?.code === 'ENOENT') {
    return 'SSH executable not found on this machine (check PATH or TRIFOLD_SSH_BIN).';
  }
  if (e?.killed || e?.signal === 'SIGKILL' || e?.signal === 'SIGTERM') {
    return `SSH check timed out connecting to ${remote.sshTarget} (verify network, VPN, or ~/.ssh/config).`;
  }
  if (/no such file or directory|not a directory|can't cd to/i.test(detail)) {
    return `Remote directory does not exist on ${remote.sshTarget}: ${remote.remoteCwd}${detail ? ` (${detail})` : ''}`;
  }
  if (/permission denied|publickey|host key verification failed|passphrase/i.test(detail)) {
    return `Non-interactive SSH authentication failed for ${remote.sshTarget} (${detail}). Configure key auth or ControlMaster in ~/.ssh/config.`;
  }
  return `SSH check failed for ${remote.sshTarget}:${remote.remoteCwd}${detail ? ` (${detail})` : e?.message ? ` (${e.message})` : ''}`;
}

export function listSshHosts(opts?: { configPath?: string; homeDir?: string }): SshHostEntry[] {
  const home = opts?.homeDir ?? homedir();
  const rootConfig = opts?.configPath ?? join(home, '.ssh', 'config');
  const sshDir = dirname(rootConfig);
  const visited = new Set<string>();
  const entries = new Map<string, SshHostEntry>();

  const parseFile = (filePath: string, depth: number) => {
    if (depth > 3) return;
    const resolved = resolve(filePath);
    if (visited.has(resolved)) return;
    visited.add(resolved);
    let raw: string;
    try {
      if (!statSync(resolved, { throwIfNoEntry: false })?.isFile()) return;
      raw = readFileSync(resolved, 'utf8');
    } catch {
      return;
    }

    let currentAliases: string[] = [];
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.replace(/(^|\s)#.*$/, '').trim();
      if (!line) continue;
      const match = /^([A-Za-z][A-Za-z0-9]*)(?:\s*=\s*|\s+)(.+)$/.exec(line);
      if (!match) continue;
      const key = match[1].toLowerCase();
      const value = match[2].trim();

      if (key === 'include') {
        const patterns = value.match(/(?:"[^"]*"|'[^']*'|\S+)/g) ?? [];
        for (const rawPattern of patterns) {
          const cleaned = rawPattern.replace(/^['"]|['"]$/g, '');
          if (!cleaned) continue;
          const expanded = cleaned.startsWith('~/')
            ? join(home, cleaned.slice(2))
            : isAbsolute(cleaned)
              ? cleaned
              : join(sshDir, cleaned);
          if (/[*?[\]]/.test(expanded)) {
            try {
              for (const matched of globSync(expanded).sort()) parseFile(matched, depth + 1);
            } catch { /* Ignore unreadable include patterns. */ }
          } else {
            parseFile(expanded, depth + 1);
          }
        }
        continue;
      }

      if (key === 'match') {
        currentAliases = [];
        continue;
      }

      if (key === 'host') {
        const tokens = value.split(/\s+/).filter(Boolean);
        currentAliases = [];
        for (const token of tokens) {
          if (/[*?!]/.test(token) || !SSH_TARGET_RE.test(token) || token.length > MAX_SSH_TARGET_LEN) continue;
          currentAliases.push(token);
          if (!entries.has(token)) entries.set(token, { alias: token });
        }
        continue;
      }

      if (currentAliases.length === 0) continue;
      const cleanedVal = value.replace(/^['"]|['"]$/g, '');
      if (key === 'hostname' && cleanedVal) {
        for (const alias of currentAliases) {
          const entry = entries.get(alias);
          if (entry && !entry.hostName) entry.hostName = cleanedVal;
        }
      } else if (key === 'user' && cleanedVal) {
        for (const alias of currentAliases) {
          const entry = entries.get(alias);
          if (entry && !entry.user) entry.user = cleanedVal;
        }
      }
    }
  };

  parseFile(rootConfig, 0);
  return [...entries.values()];
}

export function testSshWorkspace(
  rawRemote: GoalRemoteConfig,
  opts?: { timeoutMs?: number; sshBin?: string },
): Promise<SshTestResult> {
  const remote = normalizeGoalRemote(rawRemote);
  if (!remote) {
    return Promise.reject(new InvalidRemoteConfigError('remote configuration is required'));
  }
  const bin = opts?.sshBin?.trim() || process.env.TRIFOLD_SSH_BIN?.trim() || 'ssh';
  const timeout = opts?.timeoutMs ?? DEFAULT_SSH_TIMEOUT_MS;
  const started = performance.now();
  const remoteCmd = `${formatRemoteCd(remote.remoteCwd)} && pwd`;
  const args = [
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=5',
    '--', remote.sshTarget, remoteCmd,
  ];

  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      { env: { ...process.env, PATH: sshPath() }, timeout, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 },
      (err, stdout, stderr) => {
        const latencyMs = Math.max(0, Math.round(performance.now() - started));
        if (err) {
          resolve({
            ok: false,
            sshTarget: remote.sshTarget,
            remoteCwd: remote.remoteCwd,
            error: formatSshFailure(remote, err, String(stderr ?? '')),
            latencyMs,
          });
          return;
        }
        const resolvedRemoteCwd = String(stdout ?? '')
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
          .at(-1) || remote.remoteCwd;
        resolve({
          ok: true,
          sshTarget: remote.sshTarget,
          remoteCwd: remote.remoteCwd,
          resolvedRemoteCwd,
          latencyMs,
        });
      },
    );
  });
}

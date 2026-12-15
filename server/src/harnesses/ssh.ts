import { execFile } from 'node:child_process';
import { globSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { GoalRemoteConfig, SshDirectoryListing, SshHostEntry, SshTestResult } from '../../../shared/types.ts';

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

function validRemotePath(path: string) {
  return path.length <= MAX_REMOTE_CWD_LEN && !/[\0\r\n]/.test(path) && path.trimEnd() === path;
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
  if (!validRemotePath(remoteCwd)) {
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

/** The local shell must pass the entire command literally to the remote shell. */
export function formatSshExample(remote: GoalRemoteConfig): string {
  const command = formatRemoteCd(remote.remoteCwd) + ' && <cmd>';
  return `ssh -o BatchMode=yes -- ${remote.sshTarget} ${shellSingleQuote(command)}`;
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

const exec = promisify(execFile);

function sshArgs(remote: GoalRemoteConfig) {
  return ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', '--', remote.sshTarget];
}

function sshOptions(timeout: number) {
  return { env: { ...process.env, PATH: sshPath() }, timeout, killSignal: 'SIGKILL' as const, maxBuffer: 64 * 1024 };
}

export class SshReadError extends Error {}

export async function readSshWorkspace(config: GoalRemoteConfig, script: string, maxBuffer: number) {
  const remote = normalizeGoalRemote(config);
  if (!remote) throw new InvalidRemoteConfigError('SSH workspace required');
  const command = `${formatRemoteCd(remote.remoteCwd)} && node --input-type=commonjs -e ${shellSingleQuote(script)}`;
  try {
    const bin = process.env.TRIFOLD_SSH_BIN?.trim() || 'ssh';
    const { stdout } = await exec(bin, [...sshArgs(remote), command], {
      ...sshOptions(30_000), maxBuffer, encoding: 'buffer',
    });
    return stdout;
  } catch (err) {
    // execFile errors include the entire command. Do not echo it or remote logs into the API.
    const e = err as { code?: unknown; killed?: boolean };
    if (e.code === 127) throw new SshReadError('远端非交互 SSH 环境需要可用的 Node.js（node）。');
    if (e.killed) throw new SshReadError('SSH 会话读取超时，请检查连接后重试。');
    throw new SshReadError('无法读取远端会话，请检查 SSH 连接、工作目录和远端 Node.js。');
  }
}

export class SshDirectoryError extends Error {}

const DIRECTORY_LIMIT = 100;
// NUL framing keeps login banners and names containing newlines out of the path list.
const listDirectories = String.raw`
  [ -r . ] && [ -x . ] || exit 1
  printf '\000%s\000' "$PWD"
  n=0
  for dir in */; do
    [ -d "$dir" ] || continue
    printf '%s\000' "$dir"
    n=$((n+1))
    [ "$n" -gt ${DIRECTORY_LIMIT} ] && break
  done
  exit 0
`;

export async function listSshDirectories(input: unknown): Promise<SshDirectoryListing> {
  const remote = normalizeGoalRemote(input);
  if (!remote) throw new InvalidRemoteConfigError('SSH workspace required');
  const bin = process.env.TRIFOLD_SSH_BIN?.trim() || 'ssh';
  const command = `${formatRemoteCd(remote.remoteCwd)} && sh -c ${shellSingleQuote(listDirectories)}`;
  let stdout: string;
  try {
    ({ stdout } = await exec(bin, [...sshArgs(remote), command], sshOptions(DEFAULT_SSH_TIMEOUT_MS)));
  } catch (err) {
    if ((err as { killed?: boolean }).killed) throw new SshDirectoryError('SSH 目录读取超时，请重试。');
    throw new SshDirectoryError('无法浏览远端目录，请检查 SSH 连接、路径和读取权限。');
  }
  const [, path, ...entries] = stdout.split('\0');
  if (!path?.startsWith('/') || !validRemotePath(path) || entries.pop() !== '' ||
      entries.some(entry => !/^[^./][^/]*\/$/.test(entry))) {
    throw new SshDirectoryError('无法识别远端目录，请手动输入路径。');
  }
  const prefix = path === '/' ? path : path + '/';
  const directories = entries.slice(0, DIRECTORY_LIMIT)
    .map(entry => entry.slice(0, -1))
    .filter(name => validRemotePath(prefix + name));
  return { path, directories, truncated: entries.length > DIRECTORY_LIMIT };
}

async function diagnoseReuse(bin: string, args: string[]): Promise<NonNullable<SshTestResult['reuse']>> {
  const probeOptions = sshOptions(1_500);
  // A successful directory check must not depend on support for OpenSSH diagnostics.
  const config = await exec(bin, ['-G', ...args], probeOptions).then(r => r.stdout, () => null);
  if (!config) return 'unknown';
  const master = /^controlmaster[ \t]+(\S+)/im.exec(config)?.[1].toLowerCase();
  const persist = /^controlpersist[ \t]+(\S+)/im.exec(config)?.[1].toLowerCase();
  const path = /^controlpath[ \t]+(.+)$/im.exec(config)?.[1].trim();
  if (!master || !persist) return 'unknown';
  if (!path || path.toLowerCase() === 'none') return 'disabled';

  // Check after cd + pwd: this may be the first connection, not a cache hit.
  const available = await exec(bin, ['-O', 'check', ...args], probeOptions).then(() => true, () => false);
  if (available) return 'available';
  return master === 'auto' && persist !== 'no' && persist !== 'false' ? 'configured' : 'disabled';
}

export async function testSshWorkspace(
  rawRemote: GoalRemoteConfig,
  opts?: { timeoutMs?: number; sshBin?: string; diagnoseReuse?: boolean },
): Promise<SshTestResult> {
  const remote = normalizeGoalRemote(rawRemote);
  if (!remote) throw new InvalidRemoteConfigError('remote configuration is required');
  const bin = opts?.sshBin?.trim() || process.env.TRIFOLD_SSH_BIN?.trim() || 'ssh';
  const timeout = opts?.timeoutMs ?? DEFAULT_SSH_TIMEOUT_MS;
  const started = performance.now();
  const remoteCmd = `${formatRemoteCd(remote.remoteCwd)} && pwd`;
  const args = sshArgs(remote);
  const elapsed = () => Math.round(performance.now() - started);
  let stdout: string;
  try {
    ({ stdout } = await exec(bin, [...args, remoteCmd], sshOptions(timeout)));
  } catch (err) {
    const stderr = (err as { stderr?: string }).stderr ?? '';
    return { ok: false, ...remote, latencyMs: elapsed(), error: formatSshFailure(remote, err, stderr) };
  }
  const resolvedRemoteCwd = stdout.trim().split(/\r?\n/).at(-1)?.trim() || remote.remoteCwd;
  const result: SshTestResult = { ok: true, ...remote, resolvedRemoteCwd, latencyMs: elapsed() };
  if (opts?.diagnoseReuse) result.reuse = await diagnoseReuse(bin, args);
  return result;
}

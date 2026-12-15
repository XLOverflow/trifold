import { execFile } from 'node:child_process';
import { accessSync, constants, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import type { HarnessDetectionOptions } from '../../../shared/interfaces.ts';
import { HARNESSES, type HarnessKind, type HarnessStatus, type ReasoningEffort, type TrifoldSettings } from '../../../shared/types.ts';

function executable(candidates: (string | undefined)[]): string | null {
  for (const path of candidates) {
    if (!path) continue;
    try {
      accessSync(path, constants.X_OK);
      if (statSync(path).isFile()) return resolve(path);
    } catch { /* Missing or inaccessible candidate. */ }
  }
  return null;
}

function binCandidates(name: HarnessKind) {
  const home = homedir();
  return [
    ...(process.env.PATH ?? '').split(delimiter).filter(Boolean),
    join(home, '.local/bin'), join(home, '.npm-global/bin'), join(home, '.volta/bin'),
    join(home, '.bun/bin'), join(home, '.cargo/bin'), join(home, 'Library/pnpm'),
    join(home, '.local/share/pnpm'), '/opt/homebrew/bin', '/usr/local/bin',
  ].map(dir => join(dir, name));
}

export function harnessPath(bin: string): string {
  const dirs = [
    dirname(process.execPath),
    dirname(bin),
    join(homedir(), '.local/bin'),
    ...(process.env.PATH ?? '').split(delimiter),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ].filter(Boolean);
  return [...new Set(dirs)].join(delimiter);
}

export function resolveCodexBin(): string | null {
  const bin = executable([process.env.TRIFOLD_CODEX_BIN, ...binCandidates('codex'),
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex']);
  if (bin) return bin;
  const root = join(homedir(), '.nvm/versions/node');
  try {
    return executable(readdirSync(root).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
      .map(version => join(root, version, 'bin/codex')));
  } catch { return null; }
}

export function resolveAgyBin(): string | null {
  return executable([process.env.TRIFOLD_AGY_BIN, ...binCandidates('agy')]);
}

export function resolveClaudeBin(): string | null {
  return executable([process.env.TRIFOLD_CLAUDE_BIN, ...binCandidates('claude')]);
}

const resolvers: Record<HarnessKind, () => string | null> = {
  codex: resolveCodexBin, agy: resolveAgyBin, claude: resolveClaudeBin,
};

export function resolveHarnessBin(kind: HarnessKind): string | null {
  return resolvers[kind]();
}

// Claude Code has no model listing command. Its public aliases always name the latest models.
// The CLI also caches the extra models that this account can pick.
function discoverClaudeModels(): { models: string[]; defaultModel: string } {
  const models = ['fable', 'opus', 'sonnet', 'haiku'];
  try {
    const path = join(process.env.CLAUDE_CONFIG_DIR || homedir(), '.claude.json');
    const extra: unknown = JSON.parse(readFileSync(path, 'utf8')).additionalModelOptionsCache;
    if (Array.isArray(extra)) models.push(...extra.map(item => item?.value).filter(value => typeof value === 'string' && value));
  } catch { /* The aliases work without the cache. */ }
  return { models: [...new Set(models)], defaultModel: '' };
}

export const codexHome = () => process.env.CODEX_HOME?.trim() || join(homedir(), '.codex');

export function discoverCodexModels(
  home = codexHome(),
): { models: string[]; defaultModel: string } {
  const found: string[] = [];
  const add = (value: unknown) => {
    if (typeof value !== 'string') return;
    const modelId = value.trim();
    if (modelId && !found.includes(modelId)) found.push(modelId);
  };
  let defaultModel = '';
  try {
    const content = readFileSync(join(home, 'config.toml'), 'utf8');
    let inTopLevel = true;
    for (const rawLine of content.split('\n')) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      if (line.startsWith('[')) {
        inTopLevel = false;
        continue;
      }
      const match = line.match(/^model\s*=\s*(["'])(.*?)\1/);
      if (match) {
        const modelId = match[2].trim();
        add(modelId);
        if (inTopLevel && !defaultModel) defaultModel = modelId;
      }
    }
  } catch { /* Missing or unreadable local config.toml; fall back cleanly to harness default. */ }
  try {
    const parsed = JSON.parse(readFileSync(join(home, 'models_cache.json'), 'utf8')) as { models?: unknown };
    if (Array.isArray(parsed?.models)) {
      const listed = parsed.models
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
        .filter((item) => item.visibility !== 'hide' && item.supported_in_api !== false)
        .sort((a, b) => {
          const pa = typeof a.priority === 'number' && Number.isFinite(a.priority) ? a.priority : Number.MAX_SAFE_INTEGER;
          const pb = typeof b.priority === 'number' && Number.isFinite(b.priority) ? b.priority : Number.MAX_SAFE_INTEGER;
          return pa - pb;
        });
      for (const item of listed) add(item.slug);
    }
  } catch { /* Missing or unreadable local models_cache.json; keep config.toml models. */ }
  return { models: found, defaultModel: defaultModel || found[0] || '' };
}

function runCli(bin: string, args: string[], timeout: number): Promise<string> {
  return new Promise((res, rej) => {
    const env = { ...process.env, PATH: harnessPath(bin) };
    execFile(bin, args, { env, timeout, killSignal: 'SIGKILL' }, (err, stdout, stderr) => {
      if (err) rej(err);
      else res(stdout.trim() || stderr.trim());
    });
  });
}

export function pickDefaultModelForEffort(models: string[], effort: ReasoningEffort = 'high'): string {
  const suffix = `-${effort.toLowerCase()}`;
  const preferred = models.find(model => model.toLowerCase().endsWith(suffix));
  return preferred || models[0] || '';
}

const HARNESS_CACHE_TTL_MS = 10 * 60 * 1000;

interface RawHarnessProbe {
  kind: HarnessKind;
  models: string[];
  discoveredDefaultModel: string;
  available: boolean;
  binaryPath: string | null;
  version: string | null;
  detail?: string;
}

interface CachedHarnessProbe {
  key: string;
  raw: RawHarnessProbe;
  fetchedAt: number;
}

const detectCache = new Map<HarnessKind, CachedHarnessProbe>();
const inflightProbes = new Map<HarnessKind, { key: string; promise: Promise<RawHarnessProbe> }>();

function fileStamp(path: string | null): string {
  if (!path) return '';
  try {
    const st = statSync(path);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return '';
  }
}

function cacheKey(kind: HarnessKind, bin: string | null): string {
  const parts = [bin ?? '', fileStamp(bin)];
  if (kind === 'codex') {
    const home = codexHome();
    parts.push(home, fileStamp(join(home, 'config.toml')), fileStamp(join(home, 'models_cache.json')));
  }
  return parts.join('\0');
}

export function parseAgyModelsOutput(out: string): string[] {
  const found: string[] = [];
  for (const rawLine of out.split('\n')) {
    const cleaned = (rawLine.split('\r').pop() ?? '').replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').trim();
    if (!cleaned || /^fetching\b/i.test(cleaned)) continue;
    const token = cleaned.split(/\s+/)[0];
    if (token && /^[a-z0-9][a-z0-9._-]*$/i.test(token) && !found.includes(token)) {
      found.push(token);
    }
  }
  return found;
}

async function discoverAgyModels(bin: string): Promise<string[]> {
  try {
    return parseAgyModelsOutput(await runCli(bin, ['models'], 8000));
  } catch {
    return [];
  }
}

async function probeHarness(kind: HarnessKind, bin: string | null): Promise<RawHarnessProbe> {
  const raw: RawHarnessProbe = {
    kind, models: [], discoveredDefaultModel: '',
    available: false, binaryPath: bin, version: null,
  };
  const hint = `Check PATH or set TRIFOLD_${kind.toUpperCase()}_BIN to the ${kind} executable.`;
  try {
    if (!bin) return { ...raw, detail: 'Executable not found. ' + hint };
    const versionOut = await runCli(bin, ['--version'], 3000);
    raw.version = versionOut.split('\n')[0] || null;
    raw.available = Boolean(raw.version);
    if (raw.available) {
      if (kind !== 'agy') {
        const discovered = kind === 'codex' ? discoverCodexModels() : discoverClaudeModels();
        raw.models = discovered.models;
        raw.discoveredDefaultModel = discovered.defaultModel;
      } else {
        raw.models = await discoverAgyModels(bin);
      }
    } else {
      raw.detail = 'No output from --version. ' + hint;
    }
  } catch (error) {
    raw.detail = String(error).slice(0, 500) + ' ' + hint;
  }
  return raw;
}

function runAndCacheProbe(kind: HarnessKind, bin: string | null, key: string): Promise<RawHarnessProbe> {
  const promise = probeHarness(kind, bin).then((raw) => {
    detectCache.set(kind, { key, raw, fetchedAt: Date.now() });
    return raw;
  }).finally(() => {
    if (inflightProbes.get(kind)?.promise === promise) inflightProbes.delete(kind);
  });
  inflightProbes.set(kind, { key, promise });
  return promise;
}

function applySettings(raw: RawHarnessProbe, settings?: TrifoldSettings): HarnessStatus {
  const effort: ReasoningEffort = settings?.defaultEffort ?? 'high';
  const discoveredDefault = raw.kind !== 'agy'
    ? raw.discoveredDefaultModel
    : pickDefaultModelForEffort(raw.models, effort);
  return {
    kind: raw.kind,
    available: raw.available,
    binaryPath: raw.binaryPath,
    version: raw.version,
    models: raw.models,
    defaultModel: raw.available ? (settings?.defaultModels?.[raw.kind] || discoveredDefault) : '',
    ...(raw.detail ? { detail: raw.detail } : {}),
  };
}

async function detect(kind: HarnessKind, settings?: TrifoldSettings, opts?: HarnessDetectionOptions): Promise<HarnessStatus> {
  const bin = resolveHarnessBin(kind);
  const key = cacheKey(kind, bin);
  const cached = detectCache.get(kind);
  const keyMatches = cached?.key === key;

  if (!opts?.forceRefresh && keyMatches && cached) {
    if (Date.now() - cached.fetchedAt >= HARNESS_CACHE_TTL_MS && !inflightProbes.has(kind)) {
      void runAndCacheProbe(kind, bin, key).catch(() => {});
    }
    return applySettings(cached.raw, settings);
  }

  if (!opts?.forceRefresh) {
    const inflight = inflightProbes.get(kind);
    if (inflight && inflight.key === key) {
      return applySettings(await inflight.promise, settings);
    }
  }

  return applySettings(await runAndCacheProbe(kind, bin, key), settings);
}

export function detectHarnesses(settings?: TrifoldSettings, opts?: HarnessDetectionOptions): Promise<HarnessStatus[]> {
  return Promise.all(HARNESSES.map(kind => detect(kind, settings, opts)));
}

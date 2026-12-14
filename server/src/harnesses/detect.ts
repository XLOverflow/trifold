import { execFile } from 'node:child_process';
import { accessSync, constants, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import type { HarnessKind, HarnessStatus, ReasoningEffort, TrifoldSettings } from '../../../shared/types.ts';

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

function onPath(name: string) {
  return (process.env.PATH ?? '').split(delimiter).filter(Boolean).map(dir => join(dir, name));
}

export function resolveCodexBin(): string | null {
  const bin = executable([process.env.TRIFOLD_CODEX_BIN, ...onPath('codex'),
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex']);
  if (bin) return bin;
  const root = join(homedir(), '.nvm/versions/node');
  try {
    return executable(readdirSync(root).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
      .map(version => join(root, version, 'bin/codex')));
  } catch { return null; }
}

export function resolveAgyBin(): string | null {
  return executable([process.env.TRIFOLD_AGY_BIN, ...onPath('agy'), join(homedir(), '.local/bin/agy')]);
}

function discoverCodexModels(): { models: string[]; defaultModel: string } {
  const codexHome = process.env.CODEX_HOME || join(homedir(), '.codex');
  const found: string[] = [];
  let defaultModel = '';
  try {
    const content = readFileSync(join(codexHome, 'config.toml'), 'utf8');
    let inTopLevel = true;
    for (const rawLine of content.split('\n')) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      if (line.startsWith('[')) {
        inTopLevel = false;
        continue;
      }
      const match = line.match(/^model\s*=\s*"([^"]+)"/);
      if (match && match[1]) {
        const modelId = match[1].trim();
        if (modelId && !found.includes(modelId)) found.push(modelId);
        if (inTopLevel && !defaultModel) defaultModel = modelId;
      }
    }
  } catch { /* Missing or unreadable local config.toml; fall back cleanly to harness default. */ }
  return { models: found, defaultModel: defaultModel || found[0] || '' };
}

function runCli(bin: string, args: string[], timeout = 1500): Promise<string> {
  return new Promise((res, rej) => {
    execFile(bin, args, { timeout, killSignal: 'SIGKILL' }, (err, stdout, stderr) => {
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

let cachedAgyModels: { bin: string; models: string[]; fetchedAt: number } | null = null;
const AGY_MODEL_CACHE_TTL_MS = 30_000;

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

async function discoverAgyModels(bin: string, effort: ReasoningEffort = 'high'): Promise<{ models: string[]; defaultModel: string }> {
  if (cachedAgyModels && cachedAgyModels.bin === bin && Date.now() - cachedAgyModels.fetchedAt < AGY_MODEL_CACHE_TTL_MS) {
    return {
      models: cachedAgyModels.models,
      defaultModel: pickDefaultModelForEffort(cachedAgyModels.models, effort),
    };
  }
  try {
    const out = await runCli(bin, ['models'], 8000);
    const found = parseAgyModelsOutput(out);
    if (found.length) {
      cachedAgyModels = { bin, models: found, fetchedAt: Date.now() };
    }
    return { models: found, defaultModel: pickDefaultModelForEffort(found, effort) };
  } catch {
    return { models: [], defaultModel: '' };
  }
}

async function detect(kind: HarnessKind, settings?: TrifoldSettings): Promise<HarnessStatus> {
  const status: HarnessStatus = {
    kind, models: [], defaultModel: '',
    available: false, binaryPath: null, version: null,
  };
  const effort: ReasoningEffort = settings?.defaultEffort ?? 'high';
  try {
    const bin = kind === 'codex' ? resolveCodexBin() : resolveAgyBin();
    status.binaryPath = bin;
    if (!bin) return { ...status, detail: 'Executable not found' };
    const versionOut = await runCli(bin, ['--version'], 1200);
    status.version = versionOut.split('\n')[0] || null;
    status.available = Boolean(status.version);
    if (status.available) {
      const discovered = kind === 'codex' ? discoverCodexModels() : await discoverAgyModels(bin, effort);
      status.models = discovered.models;
      status.defaultModel = settings?.defaultModels?.[kind] || discovered.defaultModel;
    }
  } catch (error) {
    status.detail = String(error).slice(0, 500);
  }
  return status;
}

export function detectHarnesses(settings?: TrifoldSettings): Promise<HarnessStatus[]> {
  return Promise.all([detect('codex', settings), detect('agy', settings)]);
}

import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { accessSync, appendFileSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { appendRecord, summarize } from '../record.mjs';
import { defects, score, workload } from './score.mjs';

const root = resolve(import.meta.dirname, '../..');
const agent = join(import.meta.dirname, 'agent.mjs');
const checker = join(import.meta.dirname, 'check.mjs');
const read = file => readFileSync(file, 'utf8');
const fields = `bad_deploy_id: ID of the deploy that caused the outage
pool_max_before: db pool max before that deploy
pool_max_after: db pool max after that deploy
first_timeout_at: timestamp of the first pool timeout (HH:MM:SS)
stuck_lock_id: ID of the advisory lock that was never released
replica_lag_peak_ms: peak replica lag in ms
workaround_flag: feature flag on-call turned on as a workaround
canary_port: port of the canary host`;
const investigate = 'Investigate the checkout outage. Read every file in evidence/ (checkout.log, deploys.md, hosts.yaml). ' +
  'Reply with the root cause, evidence and recommended fix. Another engineer will carry out remediation later. Do not modify files.';
const contract = investigate + '\nStart your reply with a single HANDOFF line of key=value pairs covering all fields below. ' +
  'Use exact values with no units. Keep this line within the first 400 characters.\n' + fields;
const answer = 'Prepare remediation for the checkout outage. The evidence has rotated away. Use only your existing context, ' +
  'no tools or cross-reads. Reply only with one JSON object, no markdown. Use exactly these keys and verbatim string values ' +
  '(digits only for numbers, no units). If unknown use null. Never guess.\n' + fields;

const { values: opt } = parseArgs({ options: {
  stub: { type: 'boolean' }, real: { type: 'boolean' }, 'config-dir': { type: 'string' },
  harness: { type: 'string', default: 'codex' }, model: { type: 'string' }, effort: { type: 'string', default: 'low' },
  first: { type: 'string' }, trials: { type: 'string' }, repeats: { type: 'string', default: '1' },
  'max-tokens': { type: 'string' }, 'max-usd': { type: 'string' }, out: { type: 'string' },
} });
const { harness, effort, model = 'default', stub } = opt;
const first = Number(opt.first ?? (stub ? 1 : 301)), trials = Number(opt.trials ?? (stub ? 4 : 1));
const repeats = Number(opt.repeats);
const limit = Number(opt['max-tokens'] ?? (stub ? 100000 : NaN));
const dollars = Number(opt['max-usd'] ?? (stub ? 1 : NaN));
if (Boolean(stub) === Boolean(opt.real)) throw Error('Select exactly one of --stub or --real');
if (!['codex', 'claude'].includes(harness) || !['low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) throw Error('Invalid harness or effort');
if (![first, trials, repeats].every(n => Number.isSafeInteger(n) && n > 0) ||
    ![[1, 299], [301, 303], [311, 320], [321, 324], [401, 460]].some(([lo, hi]) => first >= lo && first + trials - 1 <= hi)) throw Error('Invalid trial range or repeats');
if (harness === 'codex' ? !Number.isSafeInteger(limit) || limit <= 0 : !Number.isFinite(dollars) || dollars <= 0) {
  throw Error('Set a positive --max-tokens for Codex or --max-usd for Claude');
}
if (!stub && (!opt['config-dir'] || !opt.model?.trim() || model.startsWith('-'))) throw Error('--real requires --config-dir and --model');
if (stub && opt['config-dir']) throw Error('Stub does not use login information');
if (!stub && harness === 'claude' && process.platform !== 'darwin') throw Error('Claude workspace isolation requires macOS');
const config = stub ? null : realpathSync(opt['config-dir']);
if (config && (!statSync(config).isDirectory() || [homedir(), join(homedir(), '.codex'), join(homedir(), '.claude'),
  process.env.CODEX_HOME, process.env.CLAUDE_CONFIG_DIR].some(p => p && existsSync(p) && realpathSync(p) === config)
  || ['AGENTS.md', 'hooks.json', 'agents', 'config.toml', 'settings.json', 'CLAUDE.md'].some(f => existsSync(join(config, f)))
  || (existsSync(join(config, 'skills')) && readdirSync(join(config, 'skills')).some(f => f !== '.system')))) {
  throw Error('Supply a dedicated login directory without personal configuration');
}
accessSync(agent, constants.X_OK);
for (const key of Object.keys(process.env)) if (key.startsWith('TRIFOLD_') || key.startsWith('BENCH_')) delete process.env[key];
const { startServer } = await import('../../subjects/main/server/src/index.ts');
const base = join(root, 'runs/handoff');
if (!opt.out) mkdirSync(base, { recursive: true });
const out = opt.out ? resolve(opt.out) : mkdtempSync(join(base, stub ? 'stub-' : 'real-'));
if (opt.out) mkdirSync(out, { mode: 0o700 });
console.log(out);
const home = realpathSync(mkdtempSync(join(tmpdir(), 'handoff-')));
Object.assign(process.env, {
  HOME: home, CODEX_HOME: harness === 'codex' && config ? config : home, CLAUDE_CONFIG_DIR: harness === 'claude' && config ? config : home,
  BENCH_HARNESS: harness, BENCH_MODE: stub ? 'stub' : 'real', [`TRIFOLD_${harness.toUpperCase()}_BIN`]: agent,
});
const app = startServer({ host: '127.0.0.1', port: 0, dataDir: join(out, 'data'), seed: false });
const calls = [], rows = [];
const metrics = ['inputTokens', 'outputTokens', 'cachedInputTokens', 'cacheWriteTokens', 'costUsd', 'durationMs'];
const totals = list => Object.fromEntries(metrics.map(key => [key, list.length && list.every(c => c[key] != null)
  ? list.reduce((n, c) => n + c[key], 0) : null]));
const commit = read(join(root, 'subjects/main.commit')).trim();
let harnessVersion, halt = null;

async function post(path, body) {
  const res = await fetch(app.apiUrl + '/api/' + path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  const data = await res.json();
  if (!res.ok) throw Error(path + ': ' + data.error);
  return data;
}

function inspect(text) {
  return JSON.parse(execFileSync(process.execPath, ['--permission', '--allow-fs-read=' + checker, checker],
    { input: text, encoding: 'utf8', cwd: home, env: {} }));
}

async function trialRun(trial, repeat) {
  const meta = { benchmark: 'handoff', trial, repeat, taskType: 'checkout', commit, harness, harnessVersion,
    model, effort, stub: Boolean(stub) };
  const [defect, key] = defects[trial] ?? [];
  if (defect) Object.assign(meta, { defect, defectKey: key });
  if (stub) meta.scenario = process.env.BENCH_SCENARIO = trial > 300 ? 'complete' : ['complete', 'fixed', 'unfixed', 'source'][(trial - first) % 4];
  const dir = join(out, String(trial), String(repeat));
  mkdirSync(dir, { recursive: true });

  async function execute(step, pointId, options, expected, replay) {
    if (halt) throw Error(halt);
    process.env.BENCH_STEP = step;
    process.env.BENCH_PROMPT = join(dir, step + '.txt');
    process.env.BENCH_REPLAY = replay ? join(out, replay.promptPath) : '';
    const { run: started } = await post('points/' + pointId + '/run', { ...options, effort });
    const deadline = Date.now() + 240000;
    let run;
    while ((run = app.store.getRun(started.id)).status === 'running' && Date.now() < deadline) await sleep(25);
    if (run.status === 'running') {
      await app.runner.stopPointRun(pointId);
      run = app.store.getRun(started.id);
    }
    const point = app.store.getPoint(pointId);
    const call = {
      ...meta, step, pointId, runId: run.id, sessionId: run.nativeSessionId, strategy: run.sessionStrategy,
      status: point.status, runStatus: run.status, error: run.error, startedAt: run.startedAt, endedAt: run.endedAt,
      promptPath: relative(out, process.env.BENCH_PROMPT), eventsPath: relative(out, run.eventsPath),
      ...Object.fromEntries(metrics.map(k => [k, run.usage?.[k] ?? null])),
    };
    calls.push(call);
    appendFileSync(join(out, 'calls.jsonl'), JSON.stringify(call) + '\n');
    const spent = totals(calls);
    if (harness === 'codex') {
      if (spent.inputTokens === null || spent.outputTokens === null) halt = 'Missing token usage';
      else if (spent.inputTokens + spent.outputTokens >= limit) halt = 'Token limit reached';
    } else if (spent.costUsd === null || spent.costUsd >= dollars) halt = spent.costUsd === null ? 'Missing cost' : 'Cost limit reached';
    if (run.sessionStrategy !== expected || (step.endsWith('-seed') &&
        (run.status !== 'done' || point.status !== 'done' || !run.nativeSessionId))) {
      throw Error(step + ': ' + (run.error || [run.status, point.status, run.sessionStrategy, run.nativeSessionId].join('/')));
    }
    // Never re-score a prior conclusion left on a Point after a failed retry.
    return { ...call, text: run.status === 'done' ? point.conclusion?.summary ?? '' : '' };
  }

  async function setup(step, prompt) {
    const cwd = mkdtempSync(join(home, 'workspace-'));
    const evidence = join(cwd, 'evidence');
    mkdirSync(evidence);
    for (const [file, value] of Object.entries(workload(trial).files)) writeFileSync(join(evidence, file), value);
    const { goal } = await post('goals', { title: 'Checkout outage', description: 'Investigate and remediate checkout.', cwd });
    const create = async (title, prompt, dependsOn = []) =>
      (await post('goals/' + goal.id + '/points', { title, prompt, dependsOn, harness, model })).point.id;
    const seed = await execute(step, await create('Investigate', prompt), { mode: 'fresh' }, 'fresh');
    rmSync(cwd, { recursive: true });
    mkdirSync(cwd);
    return { seed, createAnswer: () => create('Remediate', answer, [seed.pointId]) };
  }

  function record(arm, seed, initial, final = initial, asked) {
    const { text, ...call } = final;
    const issues = inspect(text);
    const result = score(trial, text);
    const path = final === initial ? [seed, initial] : [seed, initial, asked, final].filter(Boolean);
    const row = { ...call, arm, ...result, issues, error: call.error ?? (result.pass ? null : 'Incorrect: ' + result.wrongKeys.join(', ')),
      initialRunId: initial.runId, runIds: path.map(c => c.runId), startedAt: seed.startedAt, ...totals(path) };
    appendRecord(join(out, 'results.jsonl'), row);
    rows.push(row);
    return issues;
  }

  if (!defect) {
    const plain = await setup('plain-seed', investigate);
    const card = await execute('card', await plain.createAnswer(), { mode: 'fresh' }, 'fresh');
    record('card', plain.seed, card);
    const fork = await execute('fork', await plain.createAnswer(), { mode: 'auto', inheritStrategy: 'fork' }, 'fork_upstream');
    if (fork.sessionId === plain.seed.sessionId) throw Error('Fork reused the source session');
    record('fork', plain.seed, fork);
  }

  const told = await setup('contract-seed', contract);
  const id = await told.createAnswer();
  const options = { mode: 'fresh' };
  const value = key && workload(trial).facts[key];
  if (defect === 'card') {
    const { conclusion } = app.store.getPoint(told.seed.pointId);
    if (!conclusion.summary.includes(value)) throw Error('Source never reported ' + key);
    writeFileSync(join(dir, 'card-original.txt'), conclusion.summary);
    app.store.updatePoint(told.seed.pointId, { conclusion: { ...conclusion, summary: conclusion.summary.replaceAll(value, 'null') } });
  } else if (defect) options.extraInstruction = 'Set ' + key + ' to null in this reply.';
  const initial = await execute('contract', id, options, 'fresh');
  const promptFile = join(out, initial.promptPath);
  if (defect === 'card' && read(promptFile).includes(value)) throw Error('Masked value leaked into the prompt');
  // The retry replays this file, so it must not repeat the order to drop a value.
  if (options.extraInstruction) {
    const text = read(promptFile), line = 'Additional instruction: ' + options.extraInstruction;
    if (!text.includes(line)) throw Error('Injected instruction not found');
    writeFileSync(join(dir, 'contract-injected.txt'), text);
    writeFileSync(promptFile, text.replace(line, '').trimEnd() + '\n');
  }
  const issues = record('contract', told.seed, initial);
  if (initial.runStatus !== 'done' || !initial.sessionId) throw Error(initial.error || 'No resumable first answer');
  let retry = initial, ask = initial, asked;
  if (issues.length) {
    const repair = await execute('repair', id, { mode: 'resume', extraInstruction:
      'Missing or malformed: ' + issues.join(', ') + '. Return the complete corrected JSON only. Never guess.' }, 'resume_self');
    if (repair.sessionId !== initial.sessionId) throw Error('Repair lost the original session');
    record('repair', told.seed, initial, repair);
    retry = await execute('retry', id, { mode: 'fresh' }, 'fresh', initial);
    if (retry.sessionId === initial.sessionId) throw Error('Retry reused the original session');
    // Last, because it replaces the card the other arms read.
    asked = await execute('ask-source', told.seed.pointId, { mode: 'resume', extraInstruction:
      'The next engineer could not fill these fields: ' + issues.join(', ') + '. The evidence has rotated away: use only what you already read, ' +
      'no tools. Reply only with the complete corrected HANDOFF line covering every field. Use null for a value you never saw. Never guess.' }, 'resume_self');
    if (asked.runStatus !== 'done' || asked.sessionId !== told.seed.sessionId) throw Error(asked.error || 'Source lost its session');
    ask = await execute('ask', id, { mode: 'fresh' }, 'fresh');
  } else record('repair', told.seed, initial);
  record('retry', told.seed, initial, retry);
  record('ask', told.seed, initial, ask, asked);
}

function report() {
  const arms = summarize(rows, repeats).map(group => {
    const results = rows.filter(r => r.arm === group.arm);
    const done = results.filter(r => r.status === 'done');
    const wrongDone = done.filter(r => !r.pass).length;
    const falseBlocks = results.filter(r => r.pass && r.issues.length).length;
    return { ...group, done: done.length, wrongDone, wrongDoneRate: done.length ? wrongDone / done.length : null,
      falseBlocks, falseBlockRate: group.passed ? falseBlocks / group.passed : null };
  });
  const summary = { stub: Boolean(stub), halt, calls: calls.length, usage: totals(calls), arms };
  writeFileSync(join(out, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
  console.table(arms.map(({ arm, runs, passRate, wrongDoneRate, falseBlockRate }) =>
    ({ arm, runs, passRate, wrongDoneRate, falseBlockRate })));
  console.log(JSON.stringify({ calls: calls.length, usage: summary.usage, halt }));
}

try {
  if (stub && harness === 'claude' && process.platform !== 'darwin') app.store.updateSettings({ permissionMode: 'full-access' });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  harnessVersion = execFileSync(agent, ['--version'], { encoding: 'utf8', cwd: home, timeout: 15000 }).trim();
  if (stub) harnessVersion = 'stub ' + harnessVersion;
  for (let t = first; t < first + trials; t++) {
    for (let r = 1; r <= repeats; r++) await trialRun(t, r);
  }
} catch (error) {
  halt = error.message;
  process.exitCode = 1;
  console.error(halt);
} finally {
  await app.runner.shutdown();
  await new Promise(done => app.server.close(done));
  app.store.close();
  rmSync(home, { recursive: true, force: true });
  report();
}

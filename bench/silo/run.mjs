import { requireRun } from '../plan/check.mjs';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { accessSync, appendFileSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { appendRecord } from '../record.mjs';
import { answerPrompt, cardPrompt, generate, other, sides, types } from './problem.mjs';
import { evaluate, report, results } from './score.mjs';

const string = { type: 'string' };
const { values: opt } = parseArgs({ options: {
  stub: { type: 'boolean' }, real: { type: 'boolean' }, model: string, 'config-dir': string,
  first: string, trials: string, repeats: string, effort: string, out: string, 'max-tokens': string, 'max-calls': string,
} });
const stub = Boolean(opt.stub);
if (stub === Boolean(opt.real)) throw Error('Choose --stub or --real');
const first = Number(opt.first ?? (stub ? 1 : 301)), trials = Number(opt.trials ?? 1), repeats = Number(opt.repeats ?? 1);
const count = trials * repeats * types.length;
const positive = n => Number.isSafeInteger(n) && n > 0;
if (![first, trials, repeats, count * 13].every(positive) ||
    ![[1, 299], [301, 303], [401, 460]].some(([a, b]) => first >= a && first + trials - 1 <= b)) throw Error('Invalid trial range or repeats');
const maxCalls = Number(opt['max-calls'] ?? count * 13);
const maxTokens = opt['max-tokens'] == null && stub ? null : Number(opt['max-tokens']);
const effort = opt.effort ?? 'low';
if (!['low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) throw Error('Invalid effort');
if (!positive(maxCalls) || (maxTokens !== null && !positive(maxTokens))) throw Error('Need positive --max-tokens and valid call limit');
if (!stub && (!opt.model || /^-|\s|^default$/i.test(opt.model) || !opt['config-dir'])) throw Error('--real requires explicit --model and --config-dir');
if (stub && (opt.model || opt['config-dir'])) throw Error('No login or model in stub mode');
if (opt.real) requireRun();
const config = stub ? null : realpathSync(opt['config-dir']);
if (config && (!statSync(config).isDirectory() ||
  [homedir(), join(homedir(), '.codex'), process.env.CODEX_HOME].some(p => p && existsSync(p) && realpathSync(p) === config) ||
  ['config.toml', 'AGENTS.md', 'hooks.json', 'agents'].some(f => existsSync(join(config, f))) ||
  (existsSync(join(config, 'skills')) && readdirSync(join(config, 'skills')).some(f => f !== '.system')))) {
  throw Error('Use a dedicated Codex login without personal configuration');
}
const here = import.meta.dirname, root = resolve(here, '../..');
const agent = join(here, 'agent.mjs'), checker = join(here, 'check.mjs');
accessSync(agent, constants.X_OK);
const plan = { stub, model: opt.model ?? null, effort, first, trials, repeats, minCalls: count * 9, plannedMax: count * 13,
  maxCalls, maxTokens, commit: readFileSync(join(root, 'subjects/main.commit'), 'utf8').trim() };
console.log('Planned calls:', plan.minCalls, 'to', plan.plannedMax, JSON.stringify(plan));
for (const key of Object.keys(process.env)) if (/^(TRIFOLD_|SILO_|BENCH_)/.test(key)) delete process.env[key];
const binary = stub ? null : realpathSync(execFileSync('which', ['codex'], { encoding: 'utf8' }).trim());
const harnessVersion = stub ? 'silo-stub/1' : execFileSync(binary, ['--version'], {
  env: { PATH: process.env.PATH, CODEX_HOME: config, HOME: config }, encoding: 'utf8', timeout: 15000,
}).trim() || null;
const base = join(root, 'runs/silo');
if (!opt.out) mkdirSync(base, { recursive: true });
const out = opt.out ? resolve(opt.out) : mkdtempSync(join(base, stub ? 'stub-' : 'real-'));
if (opt.out) mkdirSync(out, { mode: 0o700 });
console.log(out);
const home = realpathSync(mkdtempSync(join(tmpdir(), 'silo-')));
Object.assign(process.env, { HOME: home, CODEX_HOME: config ?? home, TRIFOLD_CODEX_BIN: agent,
  SILO_MODE: stub ? 'stub' : 'real', SILO_BIN: binary ?? '' });
const { startServer } = await import('../../subjects/main/server/src/index.ts');
const { server, runner, store } = startServer({ host: '127.0.0.1', port: 0, dataDir: join(out, 'data'), seed: false });
const calls = [];
let spent = 0, halt = null;
const save = (file, value) => writeFileSync(join(out, file), JSON.stringify(value, null, 2) + '\n');
const append = (file, value) => appendFileSync(join(out, file), JSON.stringify(value) + '\n');
for (const file of ['observations.jsonl', 'calls.jsonl', 'results.jsonl']) writeFileSync(join(out, file), '');

async function runCase(trial, taskType, repeat) {
  const { data, question } = generate(trial, taskType);
  const meta = { benchmark: 'silo', trial, repeat, taskType, commit: plan.commit, stub, harness: 'codex',
    harnessVersion, model: plan.model, effort: stub ? null : effort };
  const cwd = mkdtempSync(join(home, 'empty-'));
  const goalId = store.createGoal({ title: 'Station audit', cwd }).id;
  const taskId = store.createTask({ goalId, title: 'Compute from supplied evidence only' }).id;

  async function execute(arm, step, side, prompt, source) {
    if (calls.length >= maxCalls) throw Error('Call limit reached');
    if (maxTokens != null && spent >= maxTokens) throw Error('Token limit reached');
    const { point } = store.createPoint({ goalId, taskId, title: step === 'answer' ? 'Answer' : 'Card',
      prompt, dependsOn: source ? [source.pointId] : [], harness: 'codex', model: plan.model });
    const dir = join(String(trial), taskType, String(repeat), arm, step + '-' + side);
    process.env.SILO_DIR = join(out, dir);
    process.env.SILO_INPUT = JSON.stringify(side === 'solo' ? data : data[side]);
    mkdirSync(process.env.SILO_DIR, { recursive: true });
    const { run: start } = await runner.startPointRun({ pointId: point.id, mode: 'fresh', effort });
    const deadline = Date.now() + 240000;
    let run;
    while ((run = store.getRun(start.id)).status === 'running' && Date.now() < deadline) await sleep(20);
    if (run.status === 'running') {
      await runner.stopPointRun(point.id);
      run = store.getRun(start.id);
    }
    const observation = { ...meta, arm, step, side, pointId: point.id, runId: run.id, sourceId: source?.runId ?? null,
      status: store.getPoint(point.id).status, runStatus: run.status, strategy: run.sessionStrategy, error: run.error,
      startedAt: run.startedAt, endedAt: run.endedAt, durationMs: run.usage?.durationMs ?? null,
      crossReads: store.listCrossReadsForGoal(goalId).length,
      promptPath: join(dir, 'prompt.txt'), eventsPath: join(dir, 'events.jsonl') };
    append('observations.jsonl', observation);
    const call = evaluate(out, observation, calls);
    calls.push(call);
    append('calls.jsonl', call);
    if (!call.grade) throw Error(run.error || 'Failed run, unsafe event or isolation check');
    if (call.inputTokens == null || call.outputTokens == null) throw Error('Missing token usage');
    spent += call.inputTokens + call.outputTokens;
    return call;
  }

  for (const arm of ['free', 'contract']) {
    const cards = {};
    for (const sender of sides) cards[sender] = await execute(arm, 'card', sender, cardPrompt(question, sender, arm === 'contract'));
    for (const side of sides) await execute(arm, 'answer', side, answerPrompt(question, side), cards[other(side)]);
    if (arm === 'free') continue;
    const replacements = {};
    for (const sender of sides) {
      const text = cards[sender].message.replace(/\s+/g, ' ');
      const visible = JSON.parse(execFileSync(process.execPath, ['--permission', '--allow-fs-read=' + checker, checker],
        { env: {}, cwd, input: JSON.stringify({ question, sender, text }), encoding: 'utf8' }));
      if (visible.missing.length) replacements[sender] = await execute('ask', 'ask', sender,
        cardPrompt(question, sender, true, visible));
    }
    for (const side of sides) {
      const source = replacements[other(side)];
      if (source) await execute('ask', 'answer', side, answerPrompt(question, side), source);
    }
  }
  await execute('solo', 'answer', 'solo', answerPrompt(question, 'solo'));
}

try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  if (port === 4319) throw Error('Reserved port');
  Object.assign(plan, { port, harnessVersion });
  save('manifest.json', { ...plan, halt: 'unfinished' });
  for (let t = first; t < first + trials; t++) {
    for (let r = 1; r <= repeats; r++) for (const type of types) await runCase(t, type, r);
  }
} catch (error) {
  halt = error.message;
  console.error(halt);
  process.exitCode = 1;
} finally {
  await runner.shutdown();
  await new Promise(done => server.close(done));
  store.close();
  rmSync(home, { recursive: true, force: true });
  const rows = results(calls);
  for (const row of rows) appendRecord(join(out, 'results.jsonl'), row);
  save('manifest.json', { ...plan, halt });
  const summary = report(calls, rows, repeats, halt);
  save('summary.json', summary);
  console.log(JSON.stringify({ calls: calls.length, usage: summary.usage, halt }));
}

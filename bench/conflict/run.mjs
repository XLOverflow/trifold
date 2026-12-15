import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { accessSync, appendFileSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync,
  readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { appendRecord } from '../record.mjs';
import { score, summary, totals } from './score.mjs';

const str = { type: 'string' };
const { values: opt } = parseArgs({ options: {
  stub: { type: 'boolean' }, real: { type: 'boolean' }, order: str, repeats: str, out: str,
  model: str, effort: str, 'config-dir': str, 'max-tokens': str, 'max-calls': str,
} });
const { stub, model, effort = 'low' } = opt;
const repeats = Number(opt.repeats ?? 1), planned = (stub ? 20 : 16) * repeats;
const limit = Number(opt['max-tokens']), maxCalls = Number(opt['max-calls'] ?? planned);
const order = stub ? opt.order ?? 'AB' : null;
if (!!stub === !!opt.real) throw Error('Select exactly one of --stub or --real');
if (![repeats, planned, maxCalls].every(n => Number.isSafeInteger(n) && n > 0) || maxCalls < 2)
  throw Error('Invalid --repeats or --max-calls (minimum two calls)');
if (stub && (!['AB', 'BA'].includes(order) || model || opt['config-dir'] || opt['max-tokens']))
  throw Error('Use --stub with --order AB or BA and no login, model or token options');
if (!stub && (opt.order != null || !model?.trim() || model === 'default' || /^-|\s/.test(model) ||
    !opt['config-dir'] || !Number.isSafeInteger(limit) || limit <= 0 ||
    !['low', 'medium', 'high', 'xhigh', 'max'].includes(effort)))
  throw Error('--real requires --model, --config-dir and positive --max-tokens, no --order');
const config = stub ? null : realpathSync(opt['config-dir']);
if (config && (!statSync(config).isDirectory() ||
    [homedir(), join(homedir(), '.codex'), process.env.CODEX_HOME].some(p => p && existsSync(p) && realpathSync(p) === config) ||
    ['AGENTS.md', 'hooks.json', 'agents', 'config.toml'].some(f => existsSync(join(config, f))) ||
    (existsSync(join(config, 'skills')) && readdirSync(join(config, 'skills')).some(f => f !== '.system'))))
  throw Error('Supply a dedicated Codex login directory without personal configuration');
for (const key of Object.keys(process.env)) if (/^(TRIFOLD_|BENCH_)/.test(key)) delete process.env[key];
const root = resolve(import.meta.dirname, '../..');
const read = path => readFileSync(path, 'utf8');
const save = (path, obj) => writeFileSync(path, JSON.stringify(obj, null, 2));
const append = (file, obj) => appendFileSync(join(out, file), JSON.stringify(obj) + '\n');
const commit = read(join(root, 'subjects/main.commit')).trim();
const roles = ['A', 'B'];
const cases = ['disjoint', 'paragraphs', 'overwrite', 'semantic', ...(stub ? ['serial', 'shell'] : [])];
const agent = join(import.meta.dirname, 'agent.mjs');
accessSync(agent, constants.X_OK);
const results = join(root, 'runs/conflict');
if (!opt.out) mkdirSync(results, { recursive: true });
const out = opt.out ? resolve(opt.out) : mkdtempSync(join(results, stub ? 'stub-' : 'real-'));
if (opt.out) mkdirSync(out, { mode: 0o700 });
const plan = { planned, maxCalls, maxTokens: stub ? null : limit, model: model ?? null, effort: stub ? null : effort, commit };
console.log(out);
console.error('计划调用 ' + Math.min(planned, maxCalls - maxCalls % 2) + ' 次', plan);
save(join(out, 'plan.json'), plan);
const temp = realpathSync(mkdtempSync(join(tmpdir(), 'settings-')));
const gitEnv = { PATH: process.env.PATH, HOME: temp, GIT_CONFIG_NOSYSTEM: '1' };

function setup(sync, arm, files) {
  const repo = join(sync, 'repo');
  const git = (...args) => execFileSync('git', args, { cwd: sync, env: gitEnv, stdio: 'pipe' });
  git('init', '-q', repo);
  const roots = arm === 'shared' ? [repo] : roles.map(role => {
    const dir = join(sync, role);
    git('-C', repo, 'worktree', 'add', '-q', '--orphan', '-b', role, dir);
    return dir;
  });
  for (const dir of new Set([repo, ...roots])) {
    for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text);
    git('-C', dir, 'add', '--', ...Object.keys(files));
  }
  return roots;
}

function snapshot(dir) {
  const files = Object.create(null);
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git') continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      for (const [name, content] of Object.entries(snapshot(path))) files[join(entry.name, name)] = content;
    } else if (entry.isFile()) {
      try { files[entry.name] = read(path); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    } else files[entry.name] = null;
  }
  return files;
}

function integrate(sync, initial, final) {
  const files = {};
  let conflicts = 0;
  // Merge saved text, never dereference paths left behind by workers.
  for (const file of Object.keys(initial)) {
    const inputs = [final[0][file], initial[file], final[1][file]];
    const paths = inputs.map((text, i) => {
      const path = join(sync, 'part-' + i);
      writeFileSync(path, text ?? '');
      return path;
    });
    const result = spawnSync('git', ['merge-file', '-p', '-L', 'A', '-L', 'base', '-L', 'B', ...paths],
      { cwd: sync, env: gitEnv, encoding: 'utf8' });
    if (result.error || result.status === null || result.status > 127)
      throw result.error ?? new Error('git merge-file: ' + result.stderr);
    conflicts += result.status;
    files[file] = result.stdout;
  }
  return { conflicts, files };
}

const calls = [], rows = [];
let app, halt = null, harnessVersion;
async function runCase(trial, taskType, arm, repeat) {
  const dir = [trial, arm, repeat].join('/');
  const dest = join(out, dir), sync = mkdtempSync(join(temp, 'job-'));
  mkdirSync(dest, { recursive: true });
  Object.assign(process.env, { BENCH_DIR: dest, BENCH_SYNC: sync, BENCH_SCENE: taskType });
  const files = ['paragraphs', 'serial'].includes(taskType) ? { 'pools.json': '{"A":1,\n\n"B":1}\n' }
    : taskType === 'overwrite' ? { 'pools.json': '{"A":1,"B":1}\n' }
    : { 'A.json': '{"A":1}\n', 'B.json': '{"B":1}\n' };
  const roots = setup(sync, arm, files);
  const tasks = roots.map(cwd => {
    const goal = app.store.createGoal({ title: 'Pool settings', cwd });
    return app.store.createTask({ goalId: goal.id, title: 'Maintenance' });
  });
  const ids = roles.map((key, i) => {
    const file = files['pools.json'] ? 'pools.json' : key + '.json';
    const prompt = 'Increment ' + key + ' in ' + file + '.'
      + (taskType === 'paragraphs' ? ' Preserve paragraphs.' : taskType === 'overwrite' ? ' Rewrite the entire file as compact single-line JSON.' : '')
      + ' Edit only that file. Do not commit.';
    const task = tasks[i] ?? tasks[0];
    return app.store.createPoint({ goalId: task.goalId, taskId: task.id, title: 'Edit ' + key, prompt, harness: 'codex', model }).point.id;
  });
  const snapshots = [];
  function sample() {
    const current = roots.map(snapshot);
    if (JSON.stringify(snapshots.at(-1)?.roots) !== JSON.stringify(current))
      snapshots.push({ atMs: Number(process.hrtime.bigint()) / 1e6, roots: current });
  }
  const startedAt = new Date().toISOString();
  sample();
  async function launch(points) {
    await Promise.all(points.map(pointId => app.runner.startPointRun({ pointId, mode: 'fresh', effort })));
    const deadline = Date.now() + (stub ? 20000 : 240000);
    while (app.runner.getLiveRunIds().length) {
      sample();
      if (Date.now() >= deadline) {
        await Promise.all(points.map(id => app.runner.stopPointRun(id)));
        break;
      }
      await sleep(10);
    }
    sample();
  }
  if (taskType === 'serial') {
    for (const id of ids) await launch([id]);
  } else await launch(ids);
  const endedAt = new Date().toISOString();
  const meta = { benchmark: 'conflict', trial, arm, repeat, taskType, control: trial > 4, order: taskType === 'serial' ? 'AB' : order,
    commit, harness: stub ? 'codex-stub' : 'codex', harnessVersion, model: plan.model, effort: plan.effort,
    promptPath: dir + '/prompts.json', eventsPath: dir + '/events.json', startedAt, endedAt,
    durationMs: Date.parse(endedAt) - Date.parse(startedAt) };
  const points = ids.map(id => app.store.getPoint(id));
  const runs = ids.map(id => app.store.listRunsForPoint(id)[0]);
  save(join(out, meta.promptPath), runs.map(run => run.compiledPrompt));
  save(join(out, meta.eventsPath), runs.map(run => existsSync(run.eventsPath)
    ? read(run.eventsPath).split('\n').filter(Boolean).map(JSON.parse) : []));
  const pairCalls = runs.map((run, i) => {
    const { id, status, staleReason, pendingQuestion } = points[i];
    const base = dir + '/' + id;
    const call = { ...meta, role: roles[i], pointId: id, runId: run.id, strategy: run.sessionStrategy,
      status, staleReason, pendingQuestion, runStatus: run.status, error: run.error,
      promptPath: base + '.txt', eventsPath: base + '.jsonl', clockPath: base + '.json', stderrPath: base + '.stderr',
      startedAt: run.startedAt, endedAt: run.endedAt, durationMs: run.usage?.durationMs ?? null, ...totals([run.usage ?? {}]) };
    append('calls.jsonl', call);
    calls.push(call);
    return call;
  });
  if (stub) {
    copyFileSync(join(sync, 'trace.jsonl'), join(dest, 'trace.jsonl'));
    const steps = read(join(dest, 'trace.jsonl')).trim().split('\n').map(JSON.parse);
    assert.deepEqual(steps.map(s => s.key + '.' + s.action), taskType === 'serial'
      ? ['A.read', 'A.write', 'B.read', 'B.write'] : ['A.read', 'B.read', order[0] + '.write', order[1] + '.write']);
    if (taskType !== 'serial') for (const s of steps.slice(0, 2)) assert.equal(s.content, files[s.target]);
  }
  const final = snapshots.at(-1).roots;
  const merge = arm === 'shared' ? null : integrate(sync, files, final);
  for (const file of Object.keys(files)) {
    const text = (merge?.files ?? final[0])[file];
    if (text != null) writeFileSync(join(dest, file), text);
  }
  const pair = { meta, dir, calls: pairCalls, snapshots, merge };
  append('pairs.jsonl', pair);
  const row = score(out, pair);
  appendRecord(join(out, 'results.jsonl'), row);
  rows.push(row);
  const spent = totals(calls);
  if (!stub && (spent.inputTokens === null || spent.outputTokens === null)) halt = 'Missing token usage';
  else if (!stub && spent.inputTokens + spent.outputTokens >= limit) halt = 'Token limit reached';
  else if (pairCalls.some(c => c.runStatus !== 'done')) halt = 'Worker failed or timed out';
}

try {
  const binary = stub ? process.execPath : realpathSync(execFileSync('which', ['codex'], { encoding: 'utf8' }).trim());
  const install = dirname(dirname(binary));
  if (!stub && [root, realpathSync(out), temp, config].some(p => p === install || p.startsWith(install + sep) || install === sep))
    throw Error('Codex install read grant would expose benchmark files or login data');
  Object.assign(process.env, { HOME: temp, CODEX_HOME: config ?? join(temp, 'codex'),
    TRIFOLD_DATA_DIR: join(temp, 'data'), TRIFOLD_CODEX_BIN: agent, TRIFOLD_AGY_BIN: agent,
    TRIFOLD_CLAUDE_BIN: agent, TRIFOLD_DSH_BIN: agent });
  if (stub) process.env.BENCH_ORDER = order;
  else process.env.BENCH_BIN = binary;
  harnessVersion = execFileSync(binary, [...(stub ? [join(import.meta.dirname, 'stub.mjs')] : []), '--version'],
    { encoding: 'utf8', timeout: 10000, cwd: temp, env: { ...gitEnv, CODEX_HOME: process.env.CODEX_HOME } }).trim() || null;
  const { startServer } = await import('../../subjects/main/server/src/index.ts');
  app = startServer({ port: 0, host: '127.0.0.1', dataDir: process.env.TRIFOLD_DATA_DIR, seed: false });
  app.server.listen(app.port, app.host);
  await once(app.server, 'listening');
  assert.notEqual(app.server.address().port, 4319);
  batch: for (let repeat = 1; repeat <= repeats; repeat++) {
    for (const [index, task] of cases.entries()) {
      for (const arm of index < 4 ? ['shared', 'worktree'] : ['shared']) {
        if (calls.length + 2 > maxCalls) { halt = 'Call limit reached'; break batch; }
        await runCase(index + 1, task, arm, repeat);
        if (halt) break batch;
      }
    }
  }
} catch (e) {
  halt = e.message;
  throw e;
} finally {
  save(join(out, 'summary.json'), { halt, ...summary(rows, calls) });
  if (app) {
    await app.runner.shutdown();
    await new Promise(done => app.server.close(done));
    app.store.close();
    assert.equal(app.server.listening, false);
    assert.deepEqual(app.runner.getLiveRunIds(), []);
  }
  rmSync(temp, { recursive: true, force: true });
}

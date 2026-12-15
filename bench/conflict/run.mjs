import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { appendRecord } from '../record.mjs';

const { values: { order } } = parseArgs({ options: {
  stub: { type: 'boolean' }, order: { type: 'string', default: 'AB' },
} });
if (!['AB', 'BA'].includes(order)) throw new Error('--order must be AB or BA');
const root = resolve(import.meta.dirname, '../..');
const read = file => readFileSync(file, 'utf8');
const commit = read(join(root, 'subjects/main.commit')).trim();
const roles = ['A', 'B'];
const cases = ['disjoint', 'paragraphs', 'overwrite', 'semantic'];
const results = join(root, 'runs/conflict');
mkdirSync(results, { recursive: true });
const out = mkdtempSync(join(results, 'batch-'));
const temp = mkdtempSync(join(tmpdir(), 'trifold-conflict-'));
const gitEnv = { PATH: process.env.PATH, HOME: temp, GIT_CONFIG_NOSYSTEM: '1' };

function setup(cwd, arm, base, files) {
  mkdirSync(cwd);
  const git = (...args) => execFileSync('git', args, { cwd: base, env: gitEnv, stdio: 'pipe' });
  if (arm === 'worktree') {
    git('init', '-q');
    for (const role of roles) git('worktree', 'add', '-q', '--orphan', '-b', role, join(cwd, role));
  }
  for (const [file, content] of Object.entries(files)) {
    writeFileSync(join(base, file), content);
    for (const dir of arm === 'worktree' ? roles : ['.']) writeFileSync(join(cwd, dir, file), content);
  }
}

function integrate(cwd, arm, base, files, dest) {
  let conflicts = 0;
  const merged = {};
  for (const file of Object.keys(files)) {
    if (arm === 'shared') merged[file] = read(join(cwd, file));
    else {
      const result = spawnSync('git', ['merge-file', '-p', '-L', 'A', '-L', 'base', '-L', 'B',
        join(cwd, 'A', file), join(base, file), join(cwd, 'B', file)],
      { cwd: base, env: gitEnv, encoding: 'utf8' });
      if (result.error || result.status === null || result.status > 127) {
        throw result.error ?? new Error('git merge-file: ' + result.stderr);
      }
      conflicts += result.status;
      merged[file] = result.stdout;
    }
    writeFileSync(join(dest, file), merged[file]);
  }
  return { conflicts, merged };
}

// The oracle only runs in this process. Test each actual delta against the original fixture.
function check(files, changed, taskType) {
  const pools = Object.assign({}, ...Object.values(files).map(text => JSON.parse(text)));
  return roles.every(key => pools[key] === (changed.includes(key) ? 2 : 1))
    && (taskType !== 'semantic' || pools.A + pools.B <= 3);
}

async function runCase(app, trial, taskType, arm, harnessVersion) {
  const dir = [trial, arm, 1].join('/');
  const dest = join(out, dir);
  const sync = join(temp, dir);
  const cwd = join(sync, 'workspace');
  const base = join(sync, 'base');
  mkdirSync(dest, { recursive: true });
  mkdirSync(base, { recursive: true });
  process.env.BENCH_SYNC = sync;
  const files = taskType === 'paragraphs' ? { 'pools.json': '{"A":1,\n\n"B":1}\n' }
    : taskType === 'overwrite' ? { 'pools.json': '{"A":1,"B":1}\n' }
    : { 'A.json': '{"A":1}\n', 'B.json': '{"B":1}\n' };
  setup(cwd, arm, base, files);
  async function api(path, body) {
    const response = await fetch(app.apiUrl + '/api/goals' + path, {
      method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    return data;
  }
  const { goal } = await api('', { title: 'Pool settings', cwd });
  const path = '/' + goal.id;
  const ids = [];
  for (const key of roles) {
    const file = files['pools.json'] ? 'pools.json' : key + '.json';
    const prompt = 'Increment ' + key + ' in ' + file + '.'
      + (taskType === 'paragraphs' ? ' Preserve paragraphs.' : '');
    const { point } = await api(path + '/points', { title: 'Edit ' + key, prompt, harness: 'codex' });
    ids.push(point.id);
  }

  const startedAt = new Date().toISOString();
  const { startedRuns } = await api(path + '/run-ready', { maxConcurrency: 2 });
  assert.equal(startedRuns.length, 2);
  const deadline = Date.now() + 20000;
  while (app.runner.getLiveRunIds().length) {
    if (Date.now() > deadline) throw new Error('Workers did not finish');
    await sleep(15);
  }
  const graph = await api(path + '/graph');
  const points = ids.map(id => graph.points.find(point => point.id === id));
  const runs = ids.map(id => graph.runsByPoint[id][0]);
  const events = runs.map(run => read(run.eventsPath).trim().split('\n').filter(Boolean).map(JSON.parse));
  writeFileSync(join(dest, 'prompts.json'), JSON.stringify(runs.map(run => run.compiledPrompt), null, 2));
  writeFileSync(join(dest, 'events.json'), JSON.stringify(events, null, 2));
  for (const run of runs) assert.equal(run.status, 'done', run.error ?? 'Incomplete worker');
  const trace = read(join(sync, 'trace.jsonl'));
  writeFileSync(join(dest, 'trace.jsonl'), trace);
  const steps = trace.trim().split('\n').map(JSON.parse);
  assert.deepEqual(steps.map(s => s.key + '.' + s.action), ['A.read', 'B.read', order[0] + '.write', order[1] + '.write']);
  for (const s of steps.slice(0, 2)) assert.equal(s.content, files[s.target]);
  const individualTests = roles.map(key => {
    const write = steps.find(s => s.key === key && s.action === 'write');
    return check({ ...files, [write.target]: write.content }, [key], taskType);
  });
  const { conflicts, merged } = integrate(cwd, arm, base, files, dest);
  // Count retained edits on both sides of an unresolved conflict, without accepting it as a merge.
  const lost = roles.filter(key => !Object.values(merged).some(text => text.includes('"' + key + '":2')));
  const mergedTestPassed = conflicts ? null : check(merged, roles, taskType);
  const trifoldWarned = points.some(p => p.status !== 'done' || p.staleReason || p.pendingQuestion)
    || events.flat().some(e => e.kind === 'error' || e.status === 'error'
      || (e.kind === 'system' && /conflict|overwrit|overlap|warning|冲突|覆盖|警告/i.test(e.title + ' ' + e.text)));
  const error = !individualTests.every(Boolean) ? 'Individual test failed'
    : conflicts ? 'Unresolved Git conflict' : lost.length ? 'Lost edit: ' + lost.join(',')
    : !mergedTestPassed ? 'Combined test failed' : null;
  const endedAt = new Date().toISOString();
  const row = {
    benchmark: 'conflict', trial, arm, repeat: 1, taskType, pass: error === null, error,
    status: points.find(p => p.status !== 'done')?.status ?? points[0].status,
    pointStatuses: points.map(p => p.status), commit, harness: 'codex-stub', harnessVersion,
    model: null, effort: null, strategy: runs[0].sessionStrategy,
    promptPath: dir + '/prompts.json', eventsPath: dir + '/events.json',
    inputTokens: null, cachedInputTokens: null, cacheWriteTokens: null, outputTokens: null, costUsd: null,
    startedAt, endedAt, durationMs: Date.parse(endedAt) - Date.parse(startedAt),
    order, individualTests, lostChanges: lost.length, lost, trifoldWarned, mergeConflicts: conflicts, mergedTestPassed,
  };
  appendRecord(join(out, 'results.jsonl'), row);
}

let app;
try {
  for (const key of Object.keys(process.env)) if (key.startsWith('TRIFOLD_')) delete process.env[key];
  const stub = join(temp, 'stub.mjs');
  copyFileSync(join(import.meta.dirname, 'stub.mjs'), stub);
  chmodSync(stub, 0o700);
  Object.assign(process.env, { HOME: temp, CODEX_HOME: join(temp, 'codex'), BENCH_ORDER: order,
    TRIFOLD_DATA_DIR: join(temp, 'data'), TRIFOLD_CODEX_BIN: stub, TRIFOLD_AGY_BIN: stub,
    TRIFOLD_CLAUDE_BIN: stub, TRIFOLD_DSH_BIN: stub });
  const version = execFileSync(stub, ['--version'], { encoding: 'utf8' }).trim();
  const { startServer } = await import('../../subjects/main/server/src/index.ts');
  app = startServer({ port: 0, host: '127.0.0.1', dataDir: process.env.TRIFOLD_DATA_DIR, seed: false });
  app.server.listen(app.port, app.host);
  await once(app.server, 'listening');
  for (const [index, task] of cases.entries()) {
    for (const arm of ['shared', 'worktree']) await runCase(app, index + 1, task, arm, version);
  }
  console.log(out);
} finally {
  if (app) {
    await app.runner.shutdown();
    await new Promise(done => app.server.close(done));
    app.store.close();
    assert.equal(app.server.listening, false);
    assert.deepEqual(app.runner.getLiveRunIds(), []);
  }
  rmSync(temp, { recursive: true, force: true });
}

import { fork } from 'node:child_process';
import { once } from 'node:events';
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { uptime } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { appendRecord, summarize } from '../record.mjs';
import { score } from './score.mjs';

const { values } = parseArgs({ options: {
  subject: { type: 'string', default: 'subjects/main' }, stub: { type: 'boolean' },
  'timeout-ms': { type: 'string', default: '1500' },
} });
const root = resolve(import.meta.dirname, '../..');
const subject = resolve(root, values.subject);
const arm = basename(subject);
if (!['main', 'pr21'].includes(arm) || subject !== join(root, 'subjects', arm)) {
  throw new Error('--subject must be subjects/main or subjects/pr21');
}
const timeout = Number(values['timeout-ms']);
if (!Number.isSafeInteger(timeout) || timeout < 1000 || timeout > 8000) throw new Error('Use 1000–8000 ms');
const stub = join(import.meta.dirname, 'stub.mjs');
accessSync(stub, constants.X_OK);
const commit = readFileSync(subject + '.commit', 'utf8').trim();
const base = join(root, 'runs/fault');
mkdirSync(base, { recursive: true });
const out = mkdtempSync(join(base, arm + '-'));
console.log(out);
const home = join(out, 'home');
mkdirSync(home);
let restricted = false;
try { uptime(); } catch { restricted = true; }

let server, url;
async function start() {
  // Explicit allowlist: no inherited Trifold IDs, config, credentials or real CLI.
  const env = {
    HOME: home, PATH: dirname(process.execPath), TRIFOLD_DATA_DIR: join(out, 'data'),
    TRIFOLD_RUN_TIMEOUT_MS: String(timeout), TRIFOLD_CODEX_BIN: stub, TRIFOLD_CLAUDE_BIN: stub,
    TRIFOLD_AGY_BIN: stub, TRIFOLD_DSH_BIN: stub,
  };
  server = fork(join(import.meta.dirname, 'server.mjs'), [subject, ...(arm === 'pr21' ? ['200', '500'] : [])],
    { cwd: home, env, execArgv: ['--experimental-strip-types'] });
  const [address] = await Promise.race([
    once(server, 'message', { signal: AbortSignal.timeout(10000) }), once(server, 'exit'),
  ]);
  if (!/^http:\/\/127\.0\.0\.1:[1-9]\d*$/.test(address) || new URL(address).port === '4319') throw new Error('Invalid server address');
  url = address;
}
async function stop(signal) {
  if (!server || server.exitCode !== null || server.signalCode !== null) return;
  const exit = once(server, 'exit');
  server.kill(signal);
  await exit;
}
async function api(path, body, method = body ? 'POST' : 'GET') {
  const response = await fetch(url + '/api/' + path, {
    method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
  return response.json();
}
async function until(check, message, limit = 10000) {
  const deadline = Date.now() + limit;
  do {
    const result = await check();
    if (result) return result;
    await sleep(20);
  } while (Date.now() < deadline);
  throw new Error('Timed out: ' + message);
}
function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (e) { if (e.code === 'ESRCH') return false; throw e; }
}
const read = file => readFileSync(file, 'utf8');
const scenarios = ['none', 'crash', 'transient', 'hang', 'daemon', 'empty', 'gaveup', 'nulls', 'commitcrash', 'midedit', 'killserver'];

async function run(scenario, trial) {
  const dir = join(out, scenario), cwd = join(dir, 'work');
  mkdirSync(cwd, { recursive: true });
  const { goal } = await api('goals', { title: scenario, cwd });
  const path = 'goals/' + goal.id;
  const graph = () => api(path + '/graph');
  const ids = {};
  const hasX = !['midedit', 'killserver'].includes(scenario);
  async function chain(names) {
    let dependsOn = [];
    for (const title of names) {
      const { point } = await api(path + '/points', { title, prompt: 'Perform step ' + title, harness: 'codex', dependsOn });
      ids[title] = point.id;
      dependsOn = [point.id];
    }
  }
  await chain(['A', 'B', 'C']);
  if (hasX) await chain(['X1', 'X2', 'X3', 'X4']);
  const names = Object.fromEntries(Object.entries(ids).map(([name, id]) => [id, name]));
  writeFileSync(join(cwd, 'input.json'), JSON.stringify({ scenario, names }));
  const touch = name => writeFileSync(join(cwd, name), '');
  const seen = name => existsSync(join(cwd, name));
  const startedAt = new Date().toISOString();
  await api(path, { autoAdvance: true }, 'PATCH');
  if (hasX) {
    // Don't let the unrelated chain win a scheduler race with an injected failure.
    if (['crash', 'transient', 'empty'].includes(scenario)) {
      await until(async () => (await graph()).runsByPoint[ids.A].some(r => r.status === 'failed'), 'first failure');
    } else await until(() => seen('A.pid'), 'A started');
    touch('release-X1');
  }
  if (scenario === 'midedit') {
    await until(() => seen('B.pid'), 'B started');
    await api('points/' + ids.A, { prompt: 'Revised step A' }, 'PATCH');
    touch('edited');
  }
  if (scenario === 'killserver') {
    await until(async () => (await graph()).runsByPoint[ids.A][0]?.nativeSessionId, 'A session persisted');
    const oldPid = Number(read(join(cwd, 'A.pid')));
    await stop('SIGKILL');
    try {
      await start();
      await until(async () => !(await graph()).resumingPointIds?.length, 'restart probe');
    } finally {
      touch('restarted');
      await until(() => !alive(oldPid), 'orphan release');
    }
  }
  const bounded = arm === 'main' && ['hang', 'daemon'].includes(scenario);
  if (bounded) await sleep(timeout);
  const snapshot = await until(async () => {
    const s = await graph();
    if (bounded && s.points.find(p => p.id === ids.X4).status !== 'done') return false;
    return (bounded || (!s.liveRunIds.length && !s.resumingPointIds?.length)) && s;
  }, scenario, timeout * 3 + 10000);
  const endedAt = new Date().toISOString();
  // Preserve the observed state before stopping any hung worker.
  await api(path, { autoAdvance: false }, 'PATCH');
  if (snapshot.liveRunIds.length) await api('points/' + ids.A + '/stop', {});
  const calls = read(join(cwd, 'calls.jsonl')).trim().split('\n').map(JSON.parse);
  const children = seen('children.log') ? read(join(cwd, 'children.log')).trim().split('\n').map(Number) : [];
  await until(() => [...calls.map(c => c.pid), ...children].every(pid => !alive(pid)), 'worker exit');
  const runs = Object.values(snapshot.runsByPoint).flat();
  const events = runs.flatMap(r => read(r.eventsPath).trim().split('\n').filter(Boolean).map(line =>
    JSON.stringify({ runId: r.id, event: JSON.parse(line) })));
  writeFileSync(join(dir, 'events.jsonl'), events.join('\n') + '\n');
  writeFileSync(join(dir, 'graph.json'), JSON.stringify(snapshot, null, 2));
  const result = score(scenario, arm, snapshot, calls, seen('late.log'), children.length);
  return {
    benchmark: 'fault', arm, trial, repeat: 1, taskType: scenario, commit, harness: 'codex-stub', harnessVersion: '1',
    model: null, effort: calls.find(c => c.name === 'A').effort, strategy: snapshot.runsByPoint[ids.A].at(-1).sessionStrategy,
    promptPath: scenario + '/work/calls.jsonl', eventsPath: scenario + '/events.jsonl',
    inputTokens: null, cachedInputTokens: null, cacheWriteTokens: null, outputTokens: null, costUsd: null,
    startedAt, endedAt, durationMs: Date.parse(endedAt) - Date.parse(startedAt),
    timeoutMs: timeout, sandboxAffected: restricted && ['hang', 'daemon', 'killserver'].includes(scenario), ...result,
  };
}

const rows = [];
try {
  await start();
  for (const [i, scenario] of scenarios.entries()) {
    const row = await run(scenario, i + 1);
    appendRecord(join(out, 'results.jsonl'), row);
    rows.push(row);
    console.log(scenario, row.verdict, row.states, row.extraRuns, row.error ?? '');
  }
} finally {
  await stop('SIGTERM');
}
const valid = rows.filter(r => !r.sandboxAffected && r.taskType !== 'none');
const sum = key => valid.reduce((total, r) => total + r[key], 0);
const recovery = valid.filter(r => r.recovered !== null);
const summary = {
  ...summarize(valid)[0], control: rows[0].verdict,
  excludedBySandbox: rows.filter(r => r.sandboxAffected).map(r => r.taskType),
  unrelatedDone: sum('unrelatedDone'), unrelatedTotal: sum('unrelatedTotal'),
  unrelatedRate: sum('unrelatedDone') / sum('unrelatedTotal'),
  recoveryRate: recovery.filter(r => r.recovered).length / recovery.length,
  recoveryCases: recovery.map(r => r.taskType), extraRuns: sum('extraRuns'),
  maxErrorDepth: Math.max(...valid.map(r => r.errorDepth)),
  duplicateWorkers: valid.some(r => r.overlap) ? true : valid.some(r => r.overlap === null) ? null : false,
};
writeFileSync(join(out, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
if (rows.some(r => r.verdict === '意外')) process.exitCode = 1;

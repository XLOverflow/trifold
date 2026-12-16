import { requireRun } from '../plan/check.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { accessSync, appendFileSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { appendRecord, summarize } from '../record.mjs';
import { check } from './check.mjs';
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

if (process.argv.slice(2).includes('--formal')) {
  await import('../formal.mjs');
  process.exit(process.exitCode ?? 0);
}
const { values: opt } = parseArgs({ options: {
  stub: { type: 'boolean' }, real: { type: 'boolean' }, 'config-dir': { type: 'string' },
  harness: { type: 'string', default: 'codex' }, model: { type: 'string' }, effort: { type: 'string', default: 'low' },
  'answer-harness': { type: 'string' }, 'answer-model': { type: 'string' }, 'answer-config-dir': { type: 'string' },
  single: { type: 'boolean' }, 'single-model': { type: 'string' }, recompute: { type: 'string' },
  first: { type: 'string' }, trials: { type: 'string' }, repeats: { type: 'string', default: '1' },
  'max-tokens': { type: 'string' }, 'max-usd': { type: 'string' }, out: { type: 'string' },
} });
const metrics = ['inputTokens', 'outputTokens', 'cachedInputTokens', 'cacheWriteTokens', 'costUsd', 'durationMs'];
const totals = list => Object.fromEntries(metrics.map(key => [key, list.length && list.every(c => c[key] != null)
  ? list.reduce((n, c) => n + c[key], 0) : null]));
if (opt.recompute !== undefined) {
  if (opt.real || opt.stub || !opt.recompute) throw Error('Use --recompute <batch> alone');
  await recompute(resolve(opt.recompute));
  process.exit(0);
}

const { harness, effort, stub } = opt;
const single = Boolean(opt.single || opt['single-model'] !== undefined);
const answerHarness = opt['answer-harness'] ?? harness;
const cross = answerHarness !== harness;
const model = opt['single-model'] ?? opt.model ?? (stub ? 'default' : '');
const answerModel = opt['answer-model'] ?? (cross ? (stub ? 'default' : '') : model);
const providers = [...new Set([harness, answerHarness])];
const first = Number(opt.first ?? (stub ? 1 : 301)), trials = Number(opt.trials ?? (stub ? 4 : 1));
const repeats = Number(opt.repeats);
const limit = Number(opt['max-tokens'] ?? (stub ? 100000 : NaN));
const dollars = Number(opt['max-usd'] ?? (stub ? 1 : NaN));
if (Boolean(stub) === Boolean(opt.real)) throw Error('Select exactly one of --stub or --real');
if (!providers.every(h => ['codex', 'claude'].includes(h)) || !['low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) throw Error('Invalid harness or effort');
if (![first, trials, repeats].every(n => Number.isSafeInteger(n) && n > 0) ||
    ![[1, 299], [301, 303], [311, 320], [321, 324], [401, 460]].some(([lo, hi]) => first >= lo && first + trials - 1 <= hi)) throw Error('Invalid trial range or repeats');
if (single && Object.keys(opt).some(k => k.startsWith('answer-'))) throw Error('Run --single separately from handoff');
if (!cross && opt['answer-config-dir'] !== undefined) throw Error('Use --config-dir for a single harness');
if (providers.includes('codex') && (!Number.isSafeInteger(limit) || limit <= 0)) throw Error('Set a positive --max-tokens for Codex');
if (providers.includes('claude') && (!Number.isFinite(dollars) || dollars <= 0)) throw Error('Set a positive --max-usd for Claude');
for (const id of [model, answerModel]) {
  if (!id || /^-|\s/.test(id) || (!stub && id === 'default')) throw Error('Supply explicit --model and, across vendors, --answer-model');
}
if (stub && (opt['config-dir'] !== undefined || opt['answer-config-dir'] !== undefined)) throw Error('Stub does not use login information');
if (opt.real && first >= 401) throw Error('Use --formal for reserved questions');
const configs = {};
if (!stub) {
  for (const name of providers) {
    const flag = name === harness ? 'config-dir' : 'answer-config-dir';
    if (!opt[flag]) throw Error('--real requires --' + flag);
    const config = realpathSync(opt[flag]);
    if (!statSync(config).isDirectory() || [homedir(), join(homedir(), '.codex'), join(homedir(), '.claude'),
      process.env.CODEX_HOME, process.env.CLAUDE_CONFIG_DIR].some(p => p && existsSync(p) && realpathSync(p) === config)
      || ['AGENTS.md', 'hooks.json', 'agents', 'config.toml', 'settings.json', 'CLAUDE.md'].some(f => existsSync(join(config, f)))
      || (existsSync(join(config, 'skills')) && readdirSync(join(config, 'skills')).some(f => !(name === 'claude' ? ['synced', '.trash'] : ['.system']).includes(f)))) {
      throw Error('Supply a dedicated login directory without personal configuration');
    }
    if (Object.values(configs).includes(config)) throw Error('Use separate login directories for the two harnesses');
    configs[name] = config;
  }
  if (providers.includes('claude') && process.platform !== 'darwin') throw Error('Claude workspace isolation requires macOS');
  // Account-synced skills land in the login directory; --safe-mode keeps them out of the session.
  if (providers.includes('claude')) process.env.PATH = resolve(import.meta.dirname, '../no-keychain') + ':' + process.env.PATH;
}

const cases = trials * repeats;
const planted = Boolean(defects[first]) && !single;
const sources = single || planted ? 1 : 2;
const answers = single || planted ? 1 : cross ? 2 : 3;
const minCalls = cases * (sources + answers);
const maxCalls = minCalls + (single ? 0 : 4 * cases);
if (!Number.isSafeInteger(maxCalls)) throw Error('Too many repeats');
const plan = { stub: Boolean(stub), first, trials, repeats, single, effort, minCalls, maxCalls,
  source: { harness, model }, answer: { harness: answerHarness, model: answerModel },
  plannedByHarness: cross ? {
    [harness]: { minCalls: sources * cases, maxCalls: (sources + 1) * cases },
    [answerHarness]: { minCalls: answers * cases, maxCalls: (answers + 3) * cases },
  } : { [harness]: { minCalls, maxCalls } },
  maxTokens: providers.includes('codex') ? limit : null, maxUsd: providers.includes('claude') ? dollars : null,
  notApplicable: cross ? { fork: '不适用：跨厂商无法复制原生会话' } : {} };
accessSync(agent, constants.X_OK);
if (opt.real && (process.env.TRIFOLD_POINT_ID || process.env.TRIFOLD_RUN_ID)) throw Error('Real runs forbidden inside a Point');
if (opt.real) requireRun();
for (const key of Object.keys(process.env)) if (key.startsWith('TRIFOLD_') || key.startsWith('BENCH_')) delete process.env[key];
const { startServer } = await import('../../subjects/main/server/src/index.ts');
const base = join(root, 'runs/handoff');
if (!opt.out) mkdirSync(base, { recursive: true });
const out = opt.out ? resolve(opt.out) : mkdtempSync(join(base, stub ? 'stub-' : 'real-'));
if (opt.out) mkdirSync(out, { mode: 0o700 });
console.log(out);
console.log('计划调用 ' + minCalls + '–' + maxCalls + ' 次', JSON.stringify(plan));
writeFileSync(join(out, 'plan.json'), JSON.stringify(plan, null, 2) + '\n');
const home = realpathSync(mkdtempSync(join(tmpdir(), 'handoff-')));
Object.assign(process.env, {
  HOME: home, CODEX_HOME: configs.codex ?? home, CLAUDE_CONFIG_DIR: configs.claude ?? home,
  BENCH_MODE: stub ? 'stub' : 'real', TRIFOLD_CODEX_BIN: agent, TRIFOLD_CLAUDE_BIN: agent,
});
const app = startServer({ host: '127.0.0.1', port: 0, dataDir: join(out, 'data'), seed: false });
const calls = [], rows = [];
const commit = read(join(root, 'subjects/main.commit')).trim();
const versions = {};
let halt = null;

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
  const meta = { benchmark: 'handoff', trial, repeat, taskType: 'checkout', commit, effort, stub: Boolean(stub) };
  const [defect, key] = single ? [] : defects[trial] ?? [];
  if (defect) Object.assign(meta, { defect, defectKey: key });
  if (stub) meta.scenario = process.env.BENCH_SCENARIO = trial > 300 ? 'complete' : ['complete', 'fixed', 'unfixed', 'source'][(trial - first) % 4];
  const dir = join(out, String(trial), String(repeat));
  mkdirSync(dir, { recursive: true });

  async function execute(step, pointId, options, expected, replay) {
    if (halt) throw Error(halt);
    const { harness, model } = app.store.getPoint(pointId);
    process.env.BENCH_HARNESS = harness;
    process.env.BENCH_STEP = step;
    const base = join(dir, step);
    process.env.BENCH_PROMPT = base + (step === 'contract' && defect === 'answer' ? '-injected.txt' : '.txt');
    process.env.BENCH_TRACE = base;
    if (stub && process.platform !== 'darwin') {
      app.store.updateSettings({ permissionMode: harness === 'claude' ? 'full-access' : 'workspace-write' });
    }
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
    // A rejected Claude settings probe never starts a model call.
    if (!existsSync(process.env.BENCH_PROMPT)) throw Error(run.error || step + ': executor did not launch');
    const text = run.status === 'done' ? point.conclusion?.summary ?? '' : '';
    const grade = step.endsWith('-seed') || step === 'ask-source' ? null : { ...score(trial, text), issues: inspect(text) };
    const call = {
      ...meta, harness, model, harnessVersion: versions[harness], grade, step, pointId, runId: run.id, sessionId: run.nativeSessionId, strategy: run.sessionStrategy,
      status: point.status, runStatus: run.status, error: run.error, startedAt: run.startedAt, endedAt: run.endedAt,
      promptPath: relative(out, process.env.BENCH_PROMPT), eventsPath: relative(out, run.eventsPath),
      rawEventsPath: relative(out, base + '.jsonl'), argsPath: relative(out, base + '.args.json'), stderrPath: relative(out, base + '.stderr'),
      ...Object.fromEntries(metrics.map(k => [k, run.usage?.[k] ?? null])),
    };
    calls.push(call);
    appendFileSync(join(out, 'calls.jsonl'), JSON.stringify(call) + '\n');
    const spent = totals(calls.filter(c => c.harness === harness));
    if (harness === 'codex') {
      if (spent.inputTokens === null || spent.outputTokens === null) halt = 'Missing token usage';
      else if (spent.inputTokens + spent.outputTokens >= limit) halt = 'Token limit reached';
    } else if (spent.costUsd === null || spent.costUsd >= dollars) halt = spent.costUsd === null ? 'Missing cost' : 'Cost limit reached';
    if (!step.endsWith('-seed') && readLines(run.eventsPath).some(e => e.kind === 'tool_call')) {
      throw Error(step + ': unexpected tool use after investigation');
    }
    if (run.sessionStrategy !== expected || (step.endsWith('-seed') &&
        (run.status !== 'done' || point.status !== 'done' || !run.nativeSessionId))) {
      throw Error(step + ': ' + (run.error || [run.status, point.status, run.sessionStrategy, run.nativeSessionId].join('/')));
    }
    return call;
  }

  async function setup(step, prompt) {
    const cwd = mkdtempSync(join(home, 'workspace-'));
    const evidence = join(cwd, 'evidence');
    mkdirSync(evidence);
    for (const [file, value] of Object.entries(workload(trial).files)) writeFileSync(join(evidence, file), value);
    const { goal } = await post('goals', { title: 'Checkout outage', description: 'Investigate and remediate checkout.', cwd });
    const create = async (title, prompt, dependsOn = []) =>
      (await post('goals/' + goal.id + '/points', { title, prompt, dependsOn, ...(dependsOn.length ? plan.answer : plan.source) })).point.id;
    const seed = await execute(step, await create('Investigate', prompt), { mode: 'fresh' }, 'fresh');
    rmSync(cwd, { recursive: true });
    mkdirSync(cwd);
    return { seed, createAnswer: () => create('Remediate', answer, [seed.pointId]) };
  }

  function record(arm, seed, initial, final = initial, asked) {
    const path = final === initial ? [seed, initial] : [seed, initial, asked, final].filter(Boolean);
    const row = resultRow(arm, path);
    appendRecord(join(out, 'results.jsonl'), row);
    rows.push(row);
    return row.issues;
  }

  if (single) {
    const { seed } = await setup('single-seed', investigate);
    const reply = await execute('single', seed.pointId, { mode: 'resume', extraInstruction: answer }, 'resume_self');
    if (reply.sessionId !== seed.sessionId) throw Error('Single lost its investigation session');
    record('single', seed, reply);
    return;
  }

  if (!defect) {
    const plain = await setup('plain-seed', investigate);
    const card = await execute('card', await plain.createAnswer(), { mode: 'fresh' }, 'fresh');
    record('card', plain.seed, card);
    if (!cross) {
      const fork = await execute('fork', await plain.createAnswer(), { mode: 'auto', inheritStrategy: 'fork' }, 'fork_upstream');
      if (fork.sessionId === plain.seed.sessionId) throw Error('Fork reused the source session');
      record('fork', plain.seed, fork);
    }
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
  let replay = initial;
  if (options.extraInstruction) {
    const text = read(promptFile), line = 'Additional instruction: ' + options.extraInstruction;
    if (!text.includes(line)) throw Error('Injected instruction not found');
    const clean = join(dir, 'contract.txt');
    writeFileSync(clean, text.replace(line, '').trimEnd() + '\n');
    replay = { promptPath: relative(out, clean) };
  }
  const issues = record('contract', told.seed, initial);
  if (initial.runStatus !== 'done' || !initial.sessionId) throw Error(initial.error || 'No resumable first answer');
  let retry = initial, ask = initial, asked;
  if (issues.length) {
    const repair = await execute('repair', id, { mode: 'resume', extraInstruction:
      'Missing or malformed: ' + issues.join(', ') + '. Return the complete corrected JSON only. Never guess.' }, 'resume_self');
    if (repair.sessionId !== initial.sessionId) throw Error('Repair lost the original session');
    record('repair', told.seed, initial, repair);
    retry = await execute('retry', id, { mode: 'fresh' }, 'fresh', replay);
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
  const summary = summarizeBatch(plan, calls, rows, halt);
  const { arms } = summary;
  writeFileSync(join(out, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
  console.table(arms.map(({ arm, runs, passRate, wrongDoneRate, falseBlockRate }) =>
    ({ arm, runs, passRate, wrongDoneRate, falseBlockRate })));
  console.log(JSON.stringify({ calls: calls.length, usage: summary.usage, byHarness: summary.byHarness, halt }));
}

try {
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  assert.notEqual(app.server.address().port, 4319);
  for (const name of providers) {
    process.env.BENCH_HARNESS = name;
    const version = execFileSync(agent, ['--version'], { encoding: 'utf8', cwd: home, timeout: 15000 }).trim();
    versions[name] = version ? (stub ? 'stub ' : '') + version : null;
  }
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

function byHarness(calls) {
  return Object.fromEntries(Array.from(Map.groupBy(calls, c => c.harness), ([name, list]) =>
    [name, { calls: list.length, usage: totals(list) }]));
}

function resultRow(arm, path) {
  const { grade, ...call } = path.at(-1);
  return { ...call, arm, ...grade, error: call.error ?? (grade.pass ? null : 'Incorrect: ' + grade.wrongKeys.join(', ')),
    initialRunId: path[1].runId, runIds: path.map(c => c.runId), startedAt: path[0].startedAt,
    ...totals(path), byHarness: byHarness(path) };
}

function summarizeBatch(plan, calls, rows, halt) {
  const byId = new Map(calls.map(c => [c.runId, c]));
  const arms = summarize(rows, plan.repeats).map(group => {
    const results = rows.filter(r => r.arm === group.arm);
    const done = results.filter(r => r.status === 'done');
    const wrongDone = done.filter(r => !r.pass).length;
    const falseBlocks = results.filter(r => r.pass && r.issues.length).length;
    const steps = results.flatMap(r => r.runIds.map(id => byId.get(id)));
    return { ...group, byHarness: byHarness(steps), done: done.length, wrongDone, wrongDoneRate: done.length ? wrongDone / done.length : null,
      falseBlocks, falseBlockRate: group.passed ? falseBlocks / group.passed : null };
  });
  return { stub: plan.stub, halt, calls: calls.length, usage: totals(calls), byHarness: byHarness(calls),
    notApplicable: plan.notApplicable, arms };
}

function readLines(file) {
  return read(file).split('\n').filter(Boolean).map(JSON.parse);
}

async function recompute(dir) {
  const { parseClaudeStreamLine, parseCodexStreamLine } = await import('../../subjects/main/server/src/harnesses/parsers.ts');
  const plan = JSON.parse(read(join(dir, 'plan.json')));
  const saved = JSON.parse(read(join(dir, 'summary.json')));
  const log = join(dir, 'calls.jsonl');
  const calls = existsSync(log) ? readLines(log) : [];
  const byId = new Map(calls.map(c => [c.runId, c]));
  assert.equal(byId.size, calls.length);
  for (const call of calls) {
    const parse = call.harness === 'claude' ? parseClaudeStreamLine : parseCodexStreamLine;
    const events = read(join(dir, call.rawEventsPath)).split('\n').flatMap(line => parse(line).events);
    if (call.step.endsWith('-seed') || call.step === 'ask-source') continue;
    const text = call.runStatus === 'done' ? events.findLast(e => e.kind === 'message' && e.text.trim())?.text.trim() ?? '' : '';
    const grade = { ...score(call.trial, text), issues: check(text) };
    assert.deepEqual(grade, call.grade, call.runId);
    call.grade = grade;
  }
  const file = join(dir, 'results.jsonl');
  const rows = (existsSync(file) ? readLines(file) : []).map(row => {
    const rebuilt = resultRow(row.arm, row.runIds.map(id => byId.get(id)));
    assert.deepEqual(rebuilt, row);
    return rebuilt;
  });
  const report = summarizeBatch(plan, calls, rows, saved.halt);
  assert.deepEqual(report, saved);
  writeFileSync(1, JSON.stringify(report, null, 2) + '\n');
}

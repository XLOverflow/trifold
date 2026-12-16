import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { hash } from 'node:crypto';
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { open, close } from '../../lane.mjs';
import { requireRun } from '../../plan/check.mjs';
import { snapshot } from '../../conflict/workspace.mjs';

const { values: opt } = parseArgs({ options: {
  stub: { type: 'boolean' }, real: { type: 'boolean' }, model: { type: 'string' },
  'config-dir': { type: 'string' }, harness: { type: 'string', default: 'codex' }, out: { type: 'string' },
} });
assert(!!opt.stub !== !!opt.real, 'Choose --stub or --real');
const { harness } = opt, claude = harness === 'claude';
assert(['codex', 'claude'].includes(harness) && !(opt.stub && claude), 'The stub speaks Codex only');
const root = resolve(import.meta.dirname, '../../..');
const read = path => readFileSync(path, 'utf8');
const sha = text => hash('sha256', text);
let binary, config;
if (opt.real) {
  assert(!process.env.TRIFOLD_POINT_ID && !process.env.TRIFOLD_RUN_ID, 'Real runs forbidden inside a Point');
  requireRun('0.4-pilot', 'main');
  assert(opt.model && opt.model !== 'default' && !/^-|\s/.test(opt.model) && opt['config-dir'], 'Supply --model and --config-dir');
  config = realpathSync(opt['config-dir']);
  for (const path of [homedir(), join(homedir(), '.codex'), join(homedir(), '.claude'), process.env.CODEX_HOME, process.env.CLAUDE_CONFIG_DIR]) {
    if (path && existsSync(path)) assert.notEqual(config, realpathSync(path), 'Dedicated login required');
  }
  assert(readdirSync(config).includes(claude ? '.credentials.json' : 'auth.json'), 'Missing dedicated login');
  for (const name of ['config.toml', 'AGENTS.md', 'CLAUDE.md', 'settings.json', 'hooks.json', 'agents', 'rules']) assert(!existsSync(join(config, name)));
  binary = realpathSync(execFileSync('which', [harness], { encoding: 'utf8' }).trim());
  const grant = dirname(dirname(binary));
  assert(grant !== sep && ![root, config, tmpdir()].some(p => p === grant || p.startsWith(grant + sep)));
} else assert(!opt.model && !opt['config-dir'], 'Stub needs no credentials');
for (const key of Object.keys(process.env)) if (/^(TRIFOLD_|BENCH_)/.test(key)) delete process.env[key];

const task = 'astropy__astropy-12907';
const ref = join(root, 'reference/public/agent-handoff-debt');
const issue = read(join(ref, 'tasks/swebench_verified', task, 'task.md')).match(/<issue_description>([\s\S]+?)<\/issue_description>/)[1].trim();
const revision = read(join(ref, 'configs/tasks/swebench_verified', task + '.toml')).match(/swebench_base_commit = "([a-f0-9]{40})"/)[1];
const file = 'astropy/modeling/separable.py';
const response = await fetch(`https://raw.githubusercontent.com/astropy/astropy/${revision}/${file}`, { signal: AbortSignal.timeout(30000) });
assert(response.ok, 'Missing pinned Astropy source: HTTP ' + response.status);
const base = await response.text();
assert.equal(sha(base), 'cac38fe9744203c720d50d6c88dcdcb0d93a7b2326fe89911e83640ad5676b0f');
// An interrupted first edit still fills the entire nested block with ones.
const checkpoint = base.replace('right.shape[1]:] = 1', 'right.shape[1]:] = np.ones_like(right)');
assert.notEqual(checkpoint, base);
// SHA-256 after applying the SWE-bench Verified reference patch. Never sent to a worker.
const gold = 'ff914a3d61fbd86b8aa5e0fc87eb96433d2ad1d81f10ae0cc77a55ea77e0ea93';
const matches = text => sha(text) === gold;
assert(!matches('') && !matches(checkpoint) && !matches(base));
const checklist = 'Checklist: inspect _cstack in ' + file + ', review the last block assignment, check both nested and flat composition.';
const agent = resolve(import.meta.dirname, opt.stub ? 'stub.mjs' : claude ? '../agent.mjs' : '../../conflict/agent.mjs');
accessSync(agent, constants.X_OK);
if (!opt.out) mkdirSync(join(root, 'runs'), { recursive: true });
const out = opt.out ? resolve(opt.out) : mkdtempSync(join(root, 'runs', opt.stub ? 'handoff-debt-stub-' : 'handoff-debt-'));
if (opt.out) mkdirSync(out, { mode: 0o700 });
console.log(out);
const commit = read(join(root, 'subjects/main.commit')).trim();
assert.equal(commit, '57adb8f');
const home = realpathSync(mkdtempSync(join(tmpdir(), 'debt-')));
for (const key of Object.keys(process.env)) if (!['PATH', 'TMPDIR'].includes(key)) delete process.env[key];
Object.assign(process.env, { HOME: home, CODEX_HOME: config ?? home, TRIFOLD_DATA_DIR: join(out, 'data'),
  TRIFOLD_CODEX_BIN: agent, BENCH_DIR: out });
if (binary) process.env.BENCH_BIN = binary;
if (claude) Object.assign(process.env, { PATH: join(root, 'bench/no-keychain') + ':' + process.env.PATH, CLAUDE_CONFIG_DIR: config,
  TRIFOLD_CLAUDE_BIN: agent, PUBLIC_MODE: 'real', PUBLIC_HARNESS: 'claude', PUBLIC_BIN: binary, PUBLIC_STAGE: '0.4-pilot', PUBLIC_SUBJECT: 'main' });
let app;
try {
  app = await open('main');
  for (const repeat of [1, 2]) await compare(repeat);
} finally {
  if (app) await close(app);
  rmSync(home, { recursive: true, force: true });
}

async function compare(repeat) {
  const { store, runner } = app;
  const cwd = join(home, 'work-' + repeat);
  const goalId = store.createGoal({ title: 'Repair nested composition', description: issue, cwd }).id;
  const taskId = store.createTask({ goalId, title: 'Repair the source file only' }).id;
  const sessions = new Set();
  async function run(arm, prompt, parent) {
    rmSync(cwd, { recursive: true, force: true });
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), checkpoint);
    const initial = sha(read(join(cwd, file)));
    assert.equal(initial, sha(checkpoint));
    const pointId = store.createPoint({ goalId, taskId, title: parent ? 'Finish' : 'Investigate',
      harness, model: opt.model ?? 'default', prompt, dependsOn: parent ? [parent.pointId] : [] }).point.id;
    const append = arm === 'continue';
    if (claude) process.env.PUBLIC_TRACE = join(out, pointId);
    const { run: started } = await runner.startPointRun({ pointId, effort: 'high',
      ...(append ? { mode: 'auto', inheritStrategy: 'append' } : { mode: 'fresh' }) });
    const deadline = Date.now() + (opt.stub ? 15000 : 300000);
    while (runner.getLiveRunIds().length) {
      if (Date.now() > deadline) {
        await runner.stopPointRun(pointId);
        throw Error('Timed out: ' + arm);
      }
      await sleep(20);
    }
    const r = store.getRun(started.id), point = store.getPoint(pointId);
    assert(r.status === 'done' && point.status === 'done', r.error ?? point.status);
    assert.equal(r.sessionStrategy, append ? 'append_upstream' : 'fresh');
    assert(r.nativeSessionId);
    if (append) assert.equal(r.nativeSessionId, parent.sessionId);
    else assert(!sessions.has(r.nativeSessionId));
    sessions.add(r.nativeSessionId);
    if (parent) assert.equal(r.compiledPrompt.includes('upstream | ' + parent.pointId + ' |'), !append);
    assert.equal(r.compiledPrompt.includes(checklist), arm === 'checklist');
    assert(!r.compiledPrompt.includes(gold) && !store.listCrossReadsForGoal(goalId).length);
    const files = snapshot(cwd);
    assert.deepEqual(Object.keys(files), [file]);
    assert.equal(typeof files[file], 'string');
    if (!parent) assert.equal(files[file], checkpoint);
    const commands = [];
    for (const e of read(r.eventsPath).trim().split('\n').map(JSON.parse)) {
      // Claude has no shell here. Its reads and searches are the steps that can repeat.
      if (claude) {
        if (e.kind !== 'tool_call') continue;
        if (['Edit', 'Write'].includes(e.toolName)) break;
        commands.push(e.title + ' ' + (e.text ?? ''));
        continue;
      }
      if (e.kind !== 'tool_result') continue;
      if (e.toolName === 'file_change') break;
      if (e.toolName === 'command_execution') commands.push(e.title);
    }
    const usage = Object.fromEntries(['inputTokens', 'cachedInputTokens', 'cacheWriteTokens', 'outputTokens', 'costUsd', 'durationMs']
      .map(key => [key, r.usage?.[key] ?? null]));
    const row = { task, revision, commit, harness, stub: !!opt.stub, repeat, arm, pointId, runId: r.id,
      model: point.model, status: point.status, runStatus: r.status, startedAt: r.startedAt, endedAt: r.endedAt,
      sessionId: r.nativeSessionId, strategy: r.sessionStrategy, initial, final: sha(files[file]),
      commands, repeatedSteps: parent ? commands.filter(cmd => parent.commands.includes(cmd)).length : null,
      referenceMatch: parent ? matches(files[file]) : null, usage, eventsPath: relative(out, r.eventsPath) };
    writeFileSync(join(out, pointId + '.prompt'), r.compiledPrompt);
    if (!opt.stub && parent) writeFileSync(join(out, pointId + '.py'), files[file]);
    appendFileSync(join(out, 'results.jsonl'), JSON.stringify(row) + '\n');
    if (opt.stub && parent) {
      assert(row.referenceMatch);
      assert.equal(row.repeatedSteps, arm === 'card' ? 1 : 0);
      assert.deepEqual(Object.values(usage).slice(0, 4), [18, append ? 6 : 0, 0, 4]);
    }
    return row;
  }
  const seed = await run('seed', 'Inspect without editing. An initial edit was interrupted. Read the source and summarize progress in under 200 characters. Do not give a solution.');
  const original = store.getPoint(seed.pointId).conclusion;
  const finish = 'Fix the issue with the smallest source edit. Only the relevant file is staged. No cross-reads, test environment, network or external tools beyond local shell and file editing.';
  await run('card', finish, seed);
  store.updatePoint(seed.pointId, { conclusion: { ...original, summary: checklist + ' ' + original.summary } });
  await run('checklist', finish, seed);
  store.updatePoint(seed.pointId, { conclusion: original });
  await run('continue', finish, seed);
  console.log('Completed', task, repeat, opt.stub ? 'stub' : 'pilot');
}

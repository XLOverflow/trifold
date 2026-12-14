import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { promisify } from 'node:util';
import { createRequestHandler } from '../server/src/api/router.ts';
import { planPointContext } from '../server/src/core/context-compiler.ts';
import { getReadyPoints } from '../server/src/core/graph.ts';
import { HarnessRunner } from '../server/src/harnesses/runner.ts';
import { TrifoldStore } from '../server/src/core/store.ts';
import { TrifoldEventBus } from '../server/src/core/events.ts';
import { detectHarnesses, parseAgyModelsOutput, pickDefaultModelForEffort } from '../server/src/harnesses/detect.ts';
import {
  extractJsonFromText, parseAgyNativeTranscript, parseAgyStreamLine,
  parseCodexNativeRollout, parseCodexStreamLine, readCodexCumulativeUsage,
} from '../server/src/harnesses/parsers.ts';

const now = '2026-12-14T00:00:00Z';

test('Codex 0.177.4: thread, reasoning, command lifecycle, answer and usage', () => {
  const parse = (value: unknown) => parseCodexStreamLine(JSON.stringify(value), now);
  assert.equal(parse({ type: 'thread.started', thread_id: 'thread' }).sessionId, 'thread');
  const item = (type: string, fields: object) => parse({ type, item: { id: 'item_0', ...fields } });
  const thinking = item('item.completed', { type: 'reasoning', text: 'Checking' });
  assert.equal(thinking.events[0].kind, 'thinking');
  assert.equal(thinking.finalMessage, undefined);
  const command = { type: 'command_execution', command: 'pwd', aggregated_output: '', status: 'in_progress' };
  assert.equal(item('item.started', command).events[0].kind, 'tool_call');
  const result = item('item.completed', { ...command, aggregated_output: '/tmp', exit_code: 0, status: 'completed' });
  assert.equal(result.events[0].kind, 'tool_result');
  assert.match(result.events[0].text, /\/tmp/);
  const answer = item('item.completed', { type: 'agent_message', text: 'Done' });
  assert.equal(answer.events[0].timestamp, now);
  assert.equal(answer.finalMessage, 'Done');
  assert.deepEqual(parse({ type: 'turn.completed', usage: { input_tokens: 20, cached_input_tokens: 5, output_tokens: 7 } }).usage,
    { inputTokens: 20, cachedInputTokens: 5, outputTokens: 7 });
  assert.equal(parse({ type: 'turn.failed', error: { message: 'failed' } }).events[0].kind, 'error');
});

function tokenCount(total: object) {
  return JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: {
    total_token_usage: total, last_token_usage: { input_tokens: 1 },
  } } });
}

test('Codex baseline uses the last complete cumulative record, not the last turn or a torn tail', t => {
  const dir = mkdtempSync(join(tmpdir(), 'trifold-usage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'rollout.jsonl');
  assert.equal(readCodexCumulativeUsage(file), null);
  writeFileSync(file, JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: null } }));
  assert.equal(readCodexCumulativeUsage(file), null);
  writeFileSync(file, [
    tokenCount({ input_tokens: 100 }),
    tokenCount({ input_tokens: 500, cached_input_tokens: 320, output_tokens: 50 }),
    JSON.stringify({ type: 'response_item', payload: { text: '测'.repeat(10000) } }),
    tokenCount({ input_tokens: 900 }).slice(0, -1),
  ].join('\n'));
  assert.deepEqual(readCodexCumulativeUsage(file),
    { inputTokens: 500, cachedInputTokens: 320, cacheWriteTokens: 0, outputTokens: 50 });
});

test('agy: nested step updates preserve whitespace, result is authoritative', () => {
  const init = parseAgyStreamLine('{"event":"init","conversation_id":"cid","init":{"model":"test-model","cwd":"/tmp"}}');
  assert.equal(init.sessionId, 'cid');
  const step = parseAgyStreamLine(JSON.stringify({ event: 'step_update', step_update: {
    conversation_id: 'cid', step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: ' there',
  } }), now);
  assert.equal(step.events[0].text, ' there');
  assert.equal(step.events[0].kind, 'message');
  assert.equal(step.finalMessage, undefined);
  const result = parseAgyStreamLine(JSON.stringify({ event: 'result', result: {
    conversation_id: 'cid', status: 'SUCCESS', response: 'Hi there', duration_seconds: 1.25,
    usage: { input_tokens: 101, output_tokens: 3 },
  } }));
  assert.equal(result.sessionId, 'cid');
  assert.equal(result.finalMessage, 'Hi there');
  assert.deepEqual(result.usage, { durationMs: 1250, inputTokens: 101, outputTokens: 3 });
  assert.deepEqual(parseAgyStreamLine(JSON.stringify({
    event: 'result', result: { status: 'SUCCESS', usage: {
      input_tokens: 80, cache_read_input_tokens: 0, cache_creation_input_tokens: 14, cost_usd: 0.003,
    } },
  })).usage, { inputTokens: 80, cachedInputTokens: 0, cacheWriteTokens: 14, costUsd: 0.003 });
  const failure = parseAgyStreamLine('{"event":"result","result":{"status":"ERROR","response":"timeout"}}');
  assert.equal(failure.events[0].kind, 'error');
  assert.equal(failure.finalMessage, undefined);
});

test('stream parsers ignore diagnostics, malformed and unknown frames', () => {
  for (const parse of [parseAgyStreamLine, parseCodexStreamLine]) {
    for (const line of ['warning', '', 'null', '{}', '{"event":"step_update"}', '{"type":"item.completed"}']) {
      assert.deepEqual(parse(line).events, []);
    }
  }
});

test('extracts balanced planner JSON without treating braces inside strings as delimiters', () => {
  const plan = { summary: 'a } " {', ops: [{ op: 'create_task', title: 'T' }] };
  const json = JSON.stringify(plan);
  for (const text of [json, '```json\n' + json + '\n```', 'prefix {invalid} ' + json + ' after {other}']) {
    assert.deepEqual(extractJsonFromText(text), plan);
  }
  assert.throws(() => extractJsonFromText('no JSON'));
});

test('native imports normalize messages, thinking and tools with contiguous indices', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'trifold-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'test.jsonl');
  const write = (rows: unknown[]) => writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n{');
  write([
    { timestamp: now, type: 'session_meta', payload: { id: 'tid', cwd: '/tmp' } },
    { timestamp: now, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'question' }] } },
    { timestamp: now, type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'answer' }] } },
    { timestamp: now, type: 'event_msg', payload: { type: 'agent_message', message: 'answer' } },
  ]);
  const codex = parseCodexNativeRollout(file);
  assert.deepEqual(codex.filter(e => e.kind === 'message').map(e => e.text), ['answer']);
  assert.equal(codex.find(e => e.kind === 'user')?.text, 'question');
  write([
    { created_at: now, type: 'USER_INPUT', content: 'question' },
    { created_at: now, type: 'PLANNER_RESPONSE', thinking: 'check', tool_calls: [{ name: 'read', args: {} }] },
    { created_at: now, type: 'GENERIC', content: 'output' },
    { created_at: now, type: 'PLANNER_RESPONSE', content: 'answer' },
  ]);
  const agy = parseAgyNativeTranscript(file);
  assert.deepEqual(agy.map(e => e.kind), ['user', 'thinking', 'tool_call', 'tool_result', 'message']);
  assert.deepEqual(agy.map(e => e.index), [0, 1, 2, 3, 4]);
});

test('detection discovers harnesses dynamically without hardcoded private models', async () => {
  const statuses = await detectHarnesses();
  assert.deepEqual(statuses.map(h => h.kind), ['codex', 'agy']);
  for (const status of statuses) {
    assert.ok(Array.isArray(status.models));
    assert.equal(typeof status.defaultModel, 'string');
    if (status.available) assert.ok(status.binaryPath && status.version);
  }
});

function fixture(t: TestContext, key = 'TRIFOLD_CODEX_BIN', apiUrl = 'http://localhost:4319') {
  const dir = mkdtempSync(join(tmpdir(), 'trifold-run-'));
  const store = new TrifoldStore(dir);
  const bus = new TrifoldEventBus();
  const oldBin = process.env[key];
  const bin = join(dir, 'stub');
  process.env[key] = bin;
  t.after(() => {
    if (oldBin === undefined) delete process.env[key];
    else process.env[key] = oldBin;
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const goalId = store.createGoal({ title: 'Goal', cwd: dir }).id;
  const taskId = store.createTask({ goalId, title: 'Task' }).id;
  const create = (title: string, ...dependsOn: string[]) =>
    store.createPoint({ goalId, taskId, title, prompt: title, dependsOn }).point.id;
  const runner = new HarnessRunner({ store, eventBus: bus, apiUrl, cliPath: 'trifold' });
  const completed = new Promise<void>(resolve => {
    const publish = bus.publish.bind(bus);
    bus.publish = event => {
      publish(event);
      if (event.type === 'run.completed') resolve();
    };
  });
  return { goalId, taskId, store, bus, bin, runner, completed, create };
}

function isolateHome(t: TestContext, home: string) {
  const previous = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
  });
}

test('install-skill copies the bundled Skill into a custom directory or the isolated default home', async t => {
  const home = mkdtempSync(join(tmpdir(), 'trifold-skill-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cli = join(import.meta.dirname, '../bin/trifold.mjs');
  const source = readFileSync(join(import.meta.dirname, '../skills/trifold/SKILL.md'), 'utf8');
  assert.match(source, /^---\nname: trifold\ndescription: .+\n---/);
  const install = (...args: string[]) => promisify(execFile)(process.execPath, [cli, 'install-skill', ...args], {
    cwd: home, env: { HOME: home },
  });
  const custom = join(home, 'custom skills', 'trifold');
  await install('--dir', custom);
  assert.equal(readFileSync(join(custom, 'SKILL.md'), 'utf8'), source);
  await install();
  assert.equal(readFileSync(join(home, '.agents/skills/trifold/SKILL.md'), 'utf8'), source);
});

test('install-skill refuses symlinks and replaces the destination rather than writing through links', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trifold-skill-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cli = join(import.meta.dirname, '../bin/trifold.mjs');
  const install = () => promisify(execFile)(process.execPath, [cli, 'install-skill', '--dir', dir]);
  const file = join(dir, 'SKILL.md'), original = join(dir, 'original');
  writeFileSync(original, 'keep');
  symlinkSync(original, file);
  await assert.rejects(install(), /symlink|symbolic link/i);
  assert.equal(readlinkSync(file), original);
  assert.equal(readFileSync(original, 'utf8'), 'keep');
  rmSync(file);
  linkSync(original, file);
  await install();
  assert.equal(readFileSync(original, 'utf8'), 'keep');
  assert.match(readFileSync(file, 'utf8'), /name: trifold/);
});

function seedCodexRollout(t: TestContext, home: string) {
  isolateHome(t, home);
  const dir = join(home, '.codex/sessions/2026/01/01');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'rollout-test-parent.jsonl');
  writeFileSync(path, tokenCount({
    input_tokens: 100000, cached_input_tokens: 90000, cache_write_tokens: 30, output_tokens: 500,
  }) + '\n');
  return path;
}

for (const strategy of ['fork', 'append', 'resume'] as const) {
  test(`Codex ${strategy} subtracts the pre-spawn rollout once and preserves run-local telemetry`, async t => {
    const { goalId, taskId, store, bin, runner, completed } = fixture(t);
    const path = seedCodexRollout(t, store.dataDir);
    const total = { input_tokens: 114632, cached_input_tokens: 104592, cache_write_tokens: 20, output_tokens: 525 };
    const parent = store.createPoint({ goalId, taskId, title: 'Parent', prompt: 'Seed' }).point;
    store.updatePointRuntime(parent.id, { status: 'done', nativeSessionId: 'parent' });
    const target = strategy === 'resume' ? parent :
      store.createPoint({ goalId, taskId, title: 'Child', prompt: 'Continue', dependsOn: [parent.id] }).point;
    writeFileSync(bin, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[1] !== '${strategy === 'fork' ? 'fork' : 'resume'}' || args.at(-2) !== 'parent') process.exit(2);
if (args[args.indexOf('-m') + 1] !== 'test-model') process.exit(3);
if (args[1] === 'resume') require('node:fs').appendFileSync(${JSON.stringify(path)}, ${JSON.stringify(tokenCount(total))});
const send = row => console.log(JSON.stringify(row));
send({type:'thread.started',thread_id:args[1] === 'fork' ? 'child' : 'parent'});
send({type:'item.completed',item:{type:'agent_message',text:'OK'}});
send({type:'turn.completed',usage:{...${JSON.stringify(total)},cost_usd:0.12}});
`, { mode: 0o755 });
    const { run } = await runner.startPointRun({
      pointId: target.id, model: 'test-model',
      ...(strategy === 'resume' ? { mode: 'resume' } : { inheritStrategy: strategy }),
    });
    await completed;
    const saved = store.getRun(run.id)!;
    assert.equal(saved.status, 'done', saved.error ?? '');
    assert.equal(saved.sessionStrategy, strategy === 'resume' ? 'resume_self' : strategy + '_upstream');
    const { ttftMs, durationMs, ...counts } = saved.usage!;
    assert.ok(ttftMs !== undefined && durationMs !== undefined && durationMs >= ttftMs);
    assert.deepEqual(counts, { inputTokens: 14632, cachedInputTokens: 14592, cacheWriteTokens: 0, outputTokens: 25, costUsd: 0.12 });
    assert.equal((100 * counts.cachedInputTokens / counts.inputTokens).toFixed(1), '99.7');
  });
}

test('Codex resume leaves smaller turn-local counters and missing fields untouched', async t => {
  const { goalId, taskId, store, bin, runner, completed } = fixture(t);
  seedCodexRollout(t, store.dataDir);
  const { point } = store.createPoint({ goalId, taskId, title: 'Resume', prompt: 'Continue' });
  store.updatePointRuntime(point.id, { nativeSessionId: 'parent' });
  writeFileSync(bin, `#!/usr/bin/env node
console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'OK'}}));
console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:40,output_tokens:3}}));
`, { mode: 0o755 });
  const { run } = await runner.startPointRun({ pointId: point.id, mode: 'resume' });
  await completed;
  const { ttftMs, durationMs, ...counts } = store.getRun(run.id)!.usage!;
  assert.deepEqual(counts, { inputTokens: 40, outputTokens: 3 });
});

test('KV benchmark runs matching strategies through an isolated server and preserves missing telemetry', async t => {
  const { bin, store } = fixture(t);
  writeFileSync(bin, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const agy = args.includes('stream-json');
const fork = args[1] === 'fork';
const append = agy ? args.includes('--conversation') : args[1] === 'resume';
const inherited = fork || append;
const prompt = agy ? args.at(-1) : fs.readFileSync(0, 'utf8');
const send = row => console.log(JSON.stringify(row));
if (!process.env.TRIFOLD_API_URL.endsWith(':' + process.env.TRIFOLD_PORT)) process.exit(2);
const seed = prompt.includes('Seed the lookup table');
if (seed) fs.writeFileSync('table', prompt);
if (inherited && (agy ? args[args.indexOf('--conversation') + 1] : args.at(-2)) !== 'seed') process.exit(3);
if (inherited && prompt.includes('K017=')) process.exit(4);
const source = inherited ? fs.readFileSync('table', 'utf8') : prompt;
const lookup = key => source.split(key + '=')[1].split('\\n')[0];
const answer = seed ? 'READY' : lookup('K017') + ':' + lookup('K143');
if (agy) {
  send({event:'init',conversation_id:seed || append ? 'seed' : 'fresh',init:{}});
  send({event:'result',result:{status:'SUCCESS',response:answer}});
} else {
  send({type:'thread.started',thread_id:seed || append ? 'seed' : fork ? 'branch' : 'fresh'});
  send({type:'item.completed',item:{type:'agent_message',text:answer}});
  send({type:'turn.completed',usage:{input_tokens:100,cached_input_tokens:append ? 90 : fork ? 80 : 0}});
}
`, { mode: 0o755 });
  const { stdout } = await promisify(execFile)(process.execPath, [
    'scripts/bench-kv-cache.mjs', '--harness', 'all', '--trials', '2', '--effort', 'low', '--json',
  ], { env: { ...process.env, HOME: store.dataDir, TRIFOLD_AGY_BIN: bin }, timeout: 20_000 });
  assert.ok(!stdout.includes(store.dataDir));
  const report = JSON.parse(stdout);
  assert.equal(report.warmups.length, 4);
  assert.deepEqual(report.samples.map((s: { strategy: string }) => s.strategy),
    ['fresh', 'fork_upstream', 'append_upstream', 'fresh', 'fork_upstream', 'append_upstream',
      'fresh', 'append_upstream', 'fresh', 'append_upstream']);
  assert.deepEqual(report.summary.map((s: { harness: string; strategy: string }) => [s.harness, s.strategy]), [
    ['codex', 'fresh'], ['codex', 'fork_upstream'], ['codex', 'append_upstream'], ['agy', 'fresh'], ['agy', 'append_upstream'],
  ]);
  assert.deepEqual(report.summary.map((s: { means: { hitRate: number | null } }) => s.means.hitRate), [0, 0.8, 0.9, null, null]);
  assert.deepEqual(report.summary.map((s: { observed: { hitRate: number } }) => s.observed.hitRate), [2, 2, 2, 0, 0]);
  for (const group of report.summary) {
    assert.equal(group.attempts, 2);
    assert.equal(group.passRate, 1);
  }
});

async function httpFixture(t: TestContext) {
  const server = createServer().listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const apiUrl = 'http://127.0.0.1:' + address.port;
  const setup = fixture(t, 'TRIFOLD_CODEX_BIN', apiUrl);
  const { store, runner, bus } = setup;
  server.on('request', createRequestHandler({ store, runner, eventBus: bus, apiUrl, staticDir: store.dataDir }));
  return { ...setup, apiUrl };
}

function stubSuccessfulWorker(bin: string) {
  writeFileSync(bin, `#!/usr/bin/env node
console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'OK'}}));
`, { mode: 0o755 });
}

test('PATCH autoAdvance starts A and each completion launches exactly the next ready Point', { timeout: 10000 }, async t => {
  const { store, bus, bin, goalId, apiUrl, create } = await httpFixture(t);
  const a = create('A'), b = create('B', a), c = create('C', b);
  const stale = create('Stale');
  store.updatePoint(stale, { status: 'stale' });
  stubSuccessfulWorker(bin);
  const events: string[] = [];
  const finished = new Promise<void>(resolve => {
    const publish = bus.publish.bind(bus);
    bus.publish = event => {
      publish(event);
      if (event.type === 'run.started' || event.type === 'run.completed') events.push(event.type + ':' + event.pointId);
      if (event.type === 'run.completed' && event.pointId === c) resolve();
    };
  });
  const response = await fetch(apiUrl + '/api/goals/' + goalId, {
    method: 'PATCH', body: JSON.stringify({ autoAdvance: true }),
  });
  assert.equal(response.status, 200);
  await finished;
  assert.deepEqual(events, [a, b, c].flatMap(id => ['run.started:' + id, 'run.completed:' + id]));
  for (const id of [a, b, c]) assert.equal(store.getPoint(id)?.status, 'done');
  assert.equal(store.getPoint(stale)?.status, 'stale');
});

test('autoAdvance fills unrelated slots after early commit but waits for exit before append', { timeout: 10000 }, async t => {
  const { store, bus, bin, goalId, create, runner } = await httpFixture(t);
  isolateHome(t, store.dataDir);
  const a = create('Parent'), b = create('Append', a);
  const independent = [create('Other'), create('Another')];
  store.updateGoal(goalId, { autoAdvance: true });
  writeFileSync(bin, `#!/usr/bin/env node
const id = process.env.TRIFOLD_POINT_ID;
if (id === '${a}') {
  console.log(JSON.stringify({type:'thread.started',thread_id:'parent-session'}));
  fetch(process.env.TRIFOLD_API_URL + '/api/points/' + id + '/agent/commit', {
    method:'POST', body:JSON.stringify({summary:'early'}),
  }).then(async res => {
    if (!res.ok || (await res.json()).point.status !== 'done') process.exit(1);
    setTimeout(() => process.exit(0), 100);
  });
} else {
  if (id === '${b}' && (process.argv[3] !== 'resume' || process.argv.at(-2) !== 'parent-session')) process.exit(2);
  console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'OK'}}));
}
`, { mode: 0o755 });
  const waves = t.mock.method(runner, 'runReadyPoints');
  const pending = new Set([a, b, ...independent]);
  let parentExitedBeforeAppend = false;
  const finished = new Promise<void>(resolve => {
    const publish = bus.publish.bind(bus);
    bus.publish = event => {
      publish(event);
      if (event.type === 'run.started' && event.pointId === b) parentExitedBeforeAppend = !pending.has(a);
      if (event.type === 'run.completed' && event.pointId) pending.delete(event.pointId);
      if (!pending.size) resolve();
    };
  });
  const { run } = await runner.startPointRun({ pointId: a });
  await finished;
  const first = await waves.mock.calls[0].result!;
  assert.deepEqual(first.skippedPointIds, [b]);
  assert.deepEqual(first.startedRuns.map(run => run.pointId), independent);
  assert.ok(parentExitedBeforeAppend);
  assert.equal(store.getRun(run.id)?.status, 'done');
  assert.equal(store.getRun(run.id)?.sessionStrategy, 'fresh');
  assert.equal(store.getPoint(a)?.conclusion?.source, 'agent_commit');
  assert.equal(store.getPoint(b)?.status, 'done');
  assert.equal(store.listRunsForPoint(b).length, 1);
});

for (const status of ['needs_human', 'failed'] as const) {
  test(`autoAdvance pauses on an independent ${status} Point even when a successor becomes ready`, async t => {
    const { goalId, store, bin, runner, create, completed } = fixture(t);
    const a = create('A'), b = create('B', a), blocker = create('Independent');
    store.updateGoal(goalId, { autoAdvance: true });
    stubSuccessfulWorker(bin);
    await runner.startPointRun({ pointId: a });
    store.updatePoint(blocker, { status });
    await completed;
    assert.equal(store.getPoint(a)?.status, 'done');
    assert.equal(store.getPoint(b)?.status, 'pending');
    assert.deepEqual(await runner.maybeAutoAdvance(goalId), { startedRuns: [], pausedReason: status });
    assert.deepEqual(store.listRunsForPoint(b), []);
    assert.equal(store.getGoal(goalId)?.autoAdvance, true);
  });
}

test('answering the last human gate without rerunning resumes autoAdvance', { timeout: 10000 }, async t => {
  const { goalId, store, bin, create, apiUrl, completed } = await httpFixture(t);
  const gate = create('Choose'), next = create('Apply', gate);
  store.updatePoint(gate, { status: 'needs_human' });
  store.updateGoal(goalId, { autoAdvance: true });
  stubSuccessfulWorker(bin);
  const response = await fetch(apiUrl + '/api/points/' + gate + '/answer', {
    method: 'POST', body: JSON.stringify({ answer: 'Use UTC', rerunPoint: false }),
  });
  assert.equal(response.status, 200);
  await completed;
  assert.deepEqual(store.listRunsForPoint(gate), []);
  assert.equal(store.getPoint(next)?.status, 'done');
});

for (const source of ['stream_extract', 'agent_commit'] as const) {
  for (const change of ['upstream version', 'upstream status', 'own prompt'] as const) {
    test(`${source} retains the result but blocks C after B's ${change} changes`, async t => {
      const { goalId, store, bin, runner, completed, create } = await httpFixture(t);
      const a = create('A'), b = create('B', a), c = create('C', b);
      store.updatePoint(a, { status: 'done', bumpVersion: true });
      writeFileSync(bin, `#!/usr/bin/env node
const send = row => console.log(JSON.stringify(row));
send({type:'thread.started',thread_id:'test-session'});
async function finish() {
  if (${source === 'agent_commit'}) {
    const url = process.env.TRIFOLD_API_URL + '/api/points/' + process.env.TRIFOLD_POINT_ID + '/agent/commit';
    const res = await fetch(url, {method:'POST',body:JSON.stringify({summary:'audit'})});
    if (!res.ok || (await res.json()).point.status !== 'stale') process.exit(1);
  }
  send({type:'item.completed',item:{type:'agent_message',text:'stream'}});
}
finish();
`, { mode: 0o755 });
      const { run } = await runner.startPointRun({ pointId: b });
      assert.deepEqual(run.upstreamVersions, { [a]: 2 });
      assert.equal(run.pointVersion, 1);
      // No await here: change the input before Node can process child stdout or the HTTP commit.
      if (change === 'upstream version') store.updatePoint(a, { prompt: 'new', bumpVersion: true });
      if (change === 'upstream status') store.updatePoint(a, { status: 'pending' });
      if (change === 'own prompt') store.updatePoint(b, { prompt: 'revised', lockedByHuman: true, bumpVersion: true });
      await completed;
      const result = store.getPoint(b)!;
      assert.equal(store.getRun(run.id)?.status, 'done');
      assert.equal(result.status, 'stale');
      assert.ok(result.staleReason);
      assert.equal(result.conclusion?.source, source);
      assert.equal(result.conclusion?.summary, source === 'agent_commit' ? 'audit' : 'stream');
      assert.equal(result.prompt, change === 'own prompt' ? 'revised' : 'B');
      assert.equal(result.sessionVersion, change === 'own prompt' ? run.pointVersion : result.version);
      if (change === 'own prompt') {
        const resumed = planPointContext({
          goal: store.getGoal(goalId)!, task: store.getTask(result.taskId)!, point: result,
          allPoints: store.listPoints(goalId), edges: store.listEdges(goalId),
          previousRuns: store.listRunsForPoint(b), apiUrl: 'http://localhost', cliPath: 'trifold', mode: 'resume',
        });
        assert.equal(resumed.hasSelfSyncDelta, true);
        assert.match(resumed.compiledPrompt, /\[SYNC DELTA[\s\S]*revised/);
      }
      const ready = getReadyPoints(store.listPoints(goalId), store.listEdges(goalId), true);
      assert.ok(!ready.some(p => p.id === c));
    });
  }
}

test('late session binding after a stale agent_commit keeps sessionVersion at run.pointVersion', async t => {
  const { goalId, taskId, store, bus, bin, runner, completed } = fixture(t);
  const server = createServer(createRequestHandler({ store, eventBus: bus, runner, staticDir: store.dataDir }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  const localRunner = new HarnessRunner({ store, eventBus: bus, apiUrl: `http://127.0.0.1:${port}`, cliPath: 'trifold' });
  const b = store.createPoint({ goalId, taskId, title: 'B', prompt: 'original B' }).point.id;
  // Stub commits BEFORE emitting thread.started (late session binding).
  writeFileSync(bin, `#!/usr/bin/env node
const send = v => console.log(JSON.stringify(v));
async function run() {
  await new Promise(r => setTimeout(r, 40));
  const url = process.env.TRIFOLD_API_URL + '/api/points/' + process.env.TRIFOLD_POINT_ID + '/agent/commit';
  await fetch(url, { method: 'POST', body: JSON.stringify({ summary: 'stale commit' }) });
  send({ type: 'thread.started', thread_id: 'late-thread' });
  send({ type: 'item.completed', item: { type: 'agent_message', text: 'done' } });
}
run();
`, { mode: 0o755 });
  const { run } = await localRunner.startPointRun({ pointId: b });
  store.updatePoint(b, { prompt: 'revised mid-run', lockedByHuman: true, bumpVersion: true });
  await completed;
  const final = store.getPoint(b)!;
  assert.equal(final.status, 'stale');
  assert.equal(final.nativeSessionId, 'late-thread');
  assert.equal(final.sessionVersion, run.pointVersion);
  const resumed = planPointContext({
    goal: store.getGoal(goalId)!, task: store.getTask(taskId)!, point: final,
    allPoints: store.listPoints(goalId), edges: store.listEdges(goalId),
    previousRuns: store.listRunsForPoint(b), apiUrl: 'http://localhost', cliPath: 'trifold', mode: 'resume',
  });
  assert.equal(resumed.hasSelfSyncDelta, true);
  assert.match(resumed.compiledPrompt, /\[SYNC DELTA[\s\S]*revised mid-run/);
});

test('runner coalesces interleaved AGY deltas, publishes indexed events and propagates staleness', async t => {
  const { goalId, taskId, store, bus, bin, runner, completed } = fixture(t, 'TRIFOLD_AGY_BIN');
  writeFileSync(bin, `#!/usr/bin/env node
if (!process.argv.at(-1).startsWith('-p=') || !process.env.TRIFOLD_RUN_ID) process.exit(1);
const send = v => console.log(JSON.stringify(v));
send({event:'init', conversation_id:'test-cid', init:{}});
for (const [index, delta, state] of [[1,'H','ACTIVE'],[2,'foo','DONE'],[1,'i','ACTIVE'],[1,'','DONE']]) {
  send({event:'step_update',step_update:{step_index:index,state,step_type:index===1?'agent_response':'thinking',text_delta:delta}});
}
send({event:'result',result:{status:'SUCCESS',response:'Hi'}});
`, { mode: 0o755 });
  const p = store.createPoint({ goalId, taskId, title: 'A', prompt: 'Test', harness: 'agy' }).point;
  const b = store.createPoint({ goalId, taskId, title: 'B', prompt: 'Test', dependsOn: [p.id] }).point;
  store.updatePoint(b.id, { status: 'done' });
  const publish = t.mock.method(bus, 'publish');
  const { run } = await runner.startPointRun({ pointId: p.id });
  assert.equal(store.getPoint(p.id)?.activeRunId, run.id);
  await completed;
  const events = bus.readSessionEvents(run.eventsPath);
  assert.deepEqual(events.filter(e => e.kind === 'message').map(e => e.text), ['Hi']);
  assert.equal(publish.mock.calls.filter(c => c.arguments[0].type === 'run.event').length, events.length);
  assert.equal(store.getRun(run.id)?.status, 'done');
  assert.equal(store.getPoint(p.id)?.nativeSessionId, 'test-cid');
  assert.equal(store.getPoint(p.id)?.sessionVersion, store.getPoint(p.id)?.version);
  assert.equal(store.getPoint(p.id)?.conclusion?.summary, 'Hi');
  assert.equal(store.getPoint(b.id)?.status, 'stale');
  assert.deepEqual(runner.getLiveRunIds(), []);
});

test('TTFT starts at spawn, ignores system frames and measures the first delta before AGY flush', async t => {
  const { goalId, taskId, store, bus, bin, runner, completed } = fixture(t, 'TRIFOLD_AGY_BIN');
  writeFileSync(bin, `#!/usr/bin/env node
const send = row => console.log(JSON.stringify(row));
send({event:'init',init:{}});
send({event:'step_update',step_update:{step_index:1,state:'ACTIVE',step_type:'agent_response',text_delta:'OK'}});
send({event:'step_update',step_update:{step_index:2,state:'DONE',step_type:'system',text:'metadata'}});
send({event:'result',result:{status:'SUCCESS',response:'OK',usage:{cached_input_tokens:8},duration_seconds:90}});
`, { mode: 0o755 });
  let clock = 100;
  t.mock.method(performance, 'now', () => clock);
  const publish = bus.publish.bind(bus);
  t.mock.method(bus, 'publish', (e: Parameters<typeof bus.publish>[0]) => {
    if (e.type === 'run.event') clock += 10;
    publish(e);
  });
  const { point } = store.createPoint({ goalId, taskId, title: 'Timing', prompt: 'Test', harness: 'agy' });
  const { run } = await runner.startPointRun({ pointId: point.id });
  await completed;
  assert.deepEqual(store.getRun(run.id)?.usage, { cachedInputTokens: 8, ttftMs: 10, durationMs: 30 });
});

test('Codex retries only a rejected --json resume and reads the prompt on stdin', async t => {
  const { goalId, taskId, store, bin, runner, completed } = fixture(t);
  const { point } = store.createPoint({ goalId, taskId, title: 'A', prompt: 'original prompt' });
  store.updatePointRuntime(point.id, { nativeSessionId: 'resume-id' });
  writeFileSync(bin, `#!/usr/bin/env node
if (!process.argv.includes('sandbox_workspace_write.network_access=true')) process.exit(1);
if (!process.argv.includes('--skip-git-repo-check')) process.exit(3);
if (process.argv.at(-2) !== 'resume-id' || process.argv.at(-1) !== '-') process.exit(1);
if (process.argv.includes('--json')) {
  console.error("error: unexpected argument '--json' found");
  process.exit(2);
}
const prompt = require('node:fs').readFileSync(0, 'utf8');
if (prompt.includes('new instruction') && !prompt.includes('original prompt')) console.log('plain answer');
`, { mode: 0o755 });
  const { run } = await runner.startPointRun({ pointId: point.id, mode: 'resume', extraInstruction: 'new instruction' });
  await completed;
  assert.equal(store.getRun(run.id)?.error, null);
  assert.equal(store.getPoint(point.id)?.conclusion?.summary, 'plain answer');
});

test('a CLI commit survives nonzero exit and subprocess stderr is retained', async t => {
  const { goalId, taskId, store, bin, runner, completed } = fixture(t);
  writeFileSync(bin, '#!/bin/sh\necho "provider failure" >&2\nexit 1\n', { mode: 0o755 });
  const { point } = store.createPoint({ goalId, taskId, title: 'A', prompt: 'test' });
  const { run } = await runner.startPointRun({ pointId: point.id });
  const conclusion = { summary: 'committed', artifacts: [], highlights: [], source: 'agent_commit' as const, updatedAt: now };
  store.updatePoint(point.id, { status: 'done', conclusion, bumpVersion: true });
  await completed;
  const final = store.getPoint(point.id)!;
  assert.equal(final.status, 'done');
  assert.deepEqual(final.conclusion, conclusion);
  assert.equal(final.version, point.version + 1);
  assert.equal(final.activeRunId, null);
  assert.equal(store.getRun(run.id)?.status, 'failed');
  assert.match(store.getRun(run.id)?.error ?? '', /provider failure/);
});

test('ready runs honor slots and stopping restores stale state', async t => {
  const { goalId, taskId, store, bin, runner } = fixture(t);
  writeFileSync(bin, '#!/usr/bin/env node\nsetInterval(() => {}, 5000);', { mode: 0o755 });
  const { point } = store.createPoint({ goalId, taskId, title: 'A', prompt: 'test' });
  const other = store.createPoint({ goalId, taskId, title: 'B', prompt: 'other' }).point;
  store.updatePoint(point.id, { status: 'stale', staleReason: 'changed' });
  const { startedRuns, skippedPointIds } = await runner.runReadyPoints({ goalId, includeStale: true, maxConcurrency: 1 });
  const stopped = await runner.stopPointRun(point.id);
  assert.equal(startedRuns.length, 1);
  assert.deepEqual(skippedPointIds, [other.id]);
  assert.equal(stopped?.status, 'stale');
  assert.equal(stopped?.staleReason, 'changed');
  assert.equal(store.getRun(startedRuns[0].id)?.status, 'stopped');
  assert.deepEqual(runner.getLiveRunIds(), []);
});

test('planner uses read-only sandbox and rejects unsupported graph patch fields', async t => {
  const { goalId, bin, runner } = fixture(t);
  writeFileSync(bin, `#!/usr/bin/env node
if (!process.argv.includes('read-only') || process.env.TRIFOLD_POINT_ID) process.exit(1);
const input = require('node:fs').readFileSync(0, 'utf8');
let op = {op:'add_edge',fromPointId:'a',toPointId:'b'};
if (!input.includes('lockedByHuman')) process.exit(2);
if (input.includes('legacy edge')) op.kind = 'informs';
if (input.includes('legacy edit')) op = {op:'update_point',pointId:'a',addPins:['invalid']};
if (input.includes('invalid patch')) op.status = 'done';
const text = JSON.stringify({summary:'plan',ops:[op]});
console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text}}));
`, { mode: 0o755 });
  const plan = await runner.planGraph({ goalId, instruction: 'link a to b' });
  assert.deepEqual(plan.ops, [{ op: 'add_edge', fromPointId: 'a', toPointId: 'b' }]);
  await assert.rejects(runner.planGraph({ goalId, instruction: 'legacy edge' }), /Invalid graph patch/);
  await assert.rejects(runner.planGraph({ goalId, instruction: 'legacy edit' }), /Invalid graph patch/);
  await assert.rejects(runner.planGraph({ goalId, instruction: 'invalid patch' }), /Invalid graph patch/);
});

test('native discovery and import expose a card and full events without accepting unrelated files', async t => {
  const { goalId, taskId, store, bus, runner } = fixture(t);
  isolateHome(t, store.dataDir);
  assert.deepEqual(await runner.listNativeSessions(), []);
  const dir = join(store.dataDir, '.codex/sessions/2026/12/14');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'rollout-2026-12-14T00-00-00-native-id.jsonl');
  writeFileSync(path, [
    { type: 'session_meta', payload: { id: 'native-id', cwd: store.dataDir } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ text: '# AGENTS.md instructions' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ text: 'Task input' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ text: 'Native answer' }] } },
  ].map(row => JSON.stringify(row)).join('\n'));
  const [session] = await runner.listNativeSessions();
  assert.equal(session.title, 'Task input');
  assert.equal(session.path, path);
  await assert.rejects(runner.importNativeSession({ ...session, goalId, taskId, path: '/other' }));
  const { point, run } = await runner.importNativeSession({ ...session, goalId, taskId });
  assert.equal(run.sessionStrategy, null);
  assert.equal(point.prompt, 'Task input');
  assert.equal(point.lastRunId, run.id);
  assert.equal(point.version, 1);
  assert.equal(point.sessionVersion, 0);
  const view = bus.buildSessionView({ point, run, crossReads: [], level: 'card' });
  assert.equal(view.card.lockedByHuman, false);
  assert.equal(view.card.conclusion?.source, 'native_import');
  assert.equal(view.card.conclusion?.summary, 'Native answer');
  assert.equal(bus.readSessionEvents(run.eventsPath).at(-1)?.text, 'Native answer');
});

test('effort selection defaults to high and honors user settings and overrides', async t => {
  assert.deepEqual(
    parseAgyModelsOutput('\r⠋ Fetching available models...\rmodel-alpha-high   Alpha (High)\nmodel-alpha-low    Alpha (Low)\n'),
    ['model-alpha-high', 'model-alpha-low'],
  );
  assert.equal(
    pickDefaultModelForEffort(['model-alpha-low', 'model-alpha-medium', 'model-alpha-high'], 'high'),
    'model-alpha-high',
  );
  assert.equal(
    pickDefaultModelForEffort(['model-alpha-low', 'model-alpha-medium'], 'xhigh'),
    'model-alpha-low',
  );

  // Codex receives model_reasoning_effort="high" by default and updates when settings change
  {
    const { goalId, taskId, store, bin, runner, completed } = fixture(t, 'TRIFOLD_CODEX_BIN');
    writeFileSync(bin, `#!/usr/bin/env node
const args = process.argv.slice(2).join(' ');
if (!args.includes('model_reasoning_effort="high"')) process.exit(11);
console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'codex high ok'}}));
`, { mode: 0o755 });
    const p = store.createPoint({ goalId, taskId, title: 'C', prompt: 'Hi', harness: 'codex' }).point;
    await runner.startPointRun({ pointId: p.id });
    await completed;
    assert.equal(store.getPoint(p.id)?.conclusion?.summary, 'codex high ok');
  }

  // AGY receives --effort high by default, uses configured default model/effort, and avoids redundant --effort for suffixed models
  {
    const { goalId, taskId, store, bus, bin, runner } = fixture(t, 'TRIFOLD_AGY_BIN');
    const seenArgs: string[][] = [];
    writeFileSync(bin, `#!/usr/bin/env node
const send = v => console.log(JSON.stringify(v));
send({event:'result',result:{status:'SUCCESS',response:JSON.stringify(process.argv.slice(2))}});
`, { mode: 0o755 });
    const runAndRead = async (pointId: string, opts?: { effort?: 'low' | 'medium' | 'high' | 'xhigh' }) => {
      const done = new Promise<void>(resolve => {
        const orig = bus.publish.bind(bus);
        bus.publish = ev => {
          orig(ev);
          if (ev.type === 'run.completed' && ev.pointId === pointId) resolve();
        };
      });
      await runner.startPointRun({ pointId, ...opts });
      await done;
      const args = JSON.parse(store.getPoint(pointId)!.conclusion!.summary) as string[];
      seenArgs.push(args);
      return args;
    };

    const pDefault = store.createPoint({ goalId, taskId, title: 'A1', prompt: 'Hi', harness: 'agy' }).point;
    const argsDefault = await runAndRead(pDefault.id);
    assert.ok(argsDefault.includes('--effort') && argsDefault[argsDefault.indexOf('--effort') + 1] === 'high');

    store.updateSettings({ defaultEffort: 'xhigh', defaultModels: { agy: 'custom-agent' } });
    const pConfigured = store.createPoint({ goalId, taskId, title: 'A2', prompt: 'Hi', harness: 'agy' }).point;
    const argsConfigured = await runAndRead(pConfigured.id);
    assert.equal(argsConfigured[argsConfigured.indexOf('--model') + 1], 'custom-agent');
    assert.equal(argsConfigured[argsConfigured.indexOf('--effort') + 1], 'xhigh');

    const pSuffixed = store.createPoint({
      goalId, taskId, title: 'A3', prompt: 'Hi', harness: 'agy', model: 'model-beta-low',
    }).point;
    const argsSuffixed = await runAndRead(pSuffixed.id);
    assert.equal(argsSuffixed[argsSuffixed.indexOf('--model') + 1], 'model-beta-low');
    assert.ok(!argsSuffixed.includes('--effort'));

    const argsOverride = await runAndRead(pSuffixed.id, { effort: 'medium' });
    assert.equal(argsOverride[argsOverride.indexOf('--effort') + 1], 'medium');
    assert.equal(seenArgs.length, 4);
  }
});

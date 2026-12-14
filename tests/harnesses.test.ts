import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { HarnessRunner } from '../server/src/harnesses/runner.ts';
import { TrifoldStore } from '../server/src/core/store.ts';
import { TrifoldEventBus } from '../server/src/core/events.ts';
import { detectHarnesses, parseAgyModelsOutput, pickDefaultModelForEffort } from '../server/src/harnesses/detect.ts';
import {
  extractJsonFromText, parseAgyNativeTranscript, parseAgyStreamLine,
  parseCodexNativeRollout, parseCodexStreamLine,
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
    { inputTokens: 20, outputTokens: 7 });
  assert.equal(parse({ type: 'turn.failed', error: { message: 'failed' } }).events[0].kind, 'error');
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

function fixture(t: TestContext, key = 'TRIFOLD_CODEX_BIN') {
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
  const runner = new HarnessRunner({ store, eventBus: bus, apiUrl: 'http://localhost:4319', cliPath: 'trifold' });
  const completed = new Promise<void>(resolve => {
    const publish = bus.publish.bind(bus);
    bus.publish = event => {
      publish(event);
      if (event.type === 'run.completed') resolve();
    };
  });
  return { goalId, taskId, store, bus, bin, runner, completed };
}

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
  assert.equal(store.getPoint(p.id)?.conclusion?.summary, 'Hi');
  assert.equal(store.getPoint(b.id)?.status, 'stale');
  assert.deepEqual(runner.getLiveRunIds(), []);
});

test('Codex retries only a rejected --json resume and reads the prompt on stdin', async t => {
  const { goalId, taskId, store, bin, runner, completed } = fixture(t);
  const { point } = store.createPoint({ goalId, taskId, title: 'A', prompt: 'original prompt' });
  store.updatePointRuntime(point.id, { nativeSessionId: 'resume-id' });
  writeFileSync(bin, `#!/usr/bin/env node
if (!process.argv.includes('sandbox_workspace_write.network_access=true')) process.exit(1);
if (process.argv.at(-2) !== 'resume-id' || process.argv.at(-1) !== '-') process.exit(1);
if (process.argv.includes('--json')) {
  console.error("error: unexpected argument '--json' found");
  process.exit(2);
}
if (require('node:fs').readFileSync(0, 'utf8').includes('original prompt')) console.log('plain answer');
`, { mode: 0o755 });
  const { run } = await runner.startPointRun({ pointId: point.id, mode: 'resume' });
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
  const previous = process.env.HOME;
  process.env.HOME = store.dataDir;
  t.after(() => {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
  });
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
  assert.equal(point.prompt, 'Task input');
  assert.equal(point.lastRunId, run.id);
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

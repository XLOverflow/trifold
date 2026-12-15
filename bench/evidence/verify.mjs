// Verify all published claims offline with node bench/evidence/verify.mjs.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { here, keyParts, lines, metadata, readBundle, sha256 } from './export.mjs';
import { score, workload } from '../handoff/score.mjs';
import { check } from '../handoff/check.mjs';
import { score as scoreFault } from '../fault/score.mjs';

const sum = (rows, key) => rows.length && rows.every(r => Number.isFinite(r[key]))
  ? rows.reduce((total, r) => total + r[key], 0) : null;
const count = (rows, predicate) => rows.filter(predicate).length;
const unique = values => [...new Set(values)];
const usage = rows => Object.fromEntries(['inputTokens','outputTokens','cachedInputTokens','cacheWriteTokens','costUsd','durationMs']
  .map(key => [key, sum(rows, key)]));
const match = (row, computed) => {
  for (const [key, value] of Object.entries(computed)) assert.deepEqual(row[key], value, key);
};

function handoff({ rows, files }, defect) {
  const calls = lines(files.get('calls.jsonl'));
  const summary = JSON.parse(files.get('summary.json'));
  match(summary, { stub: false, halt: null, calls: calls.length, usage: usage(calls) });
  const byId = new Map(calls.map(c => [c.runId, c]));
  assert.equal(byId.size, calls.length);
  assert.deepEqual(new Set(rows.flatMap(r => r.runIds)), new Set(byId.keys()));
  const selected = rows.filter(r => (r.defect ?? null) === defect);
  const n = count(selected, r => r.arm === 'contract');
  assert(n > 0);
  const steps = calls.filter(c => (c.defect ?? null) === defect);
  const pass = {}, lengths = [];
  let tools = 0, uncheckedWrong = 0, missing = 0;
  for (const c of steps) {
    const events = lines(files.get(c.eventsPath));
    assert.equal(c.runStatus, 'done');
    c.answer = events.findLast(e => e.kind === 'message').text;
    if (c.step === 'contract-seed') lengths.push(c.answer.split('\n')[0].length);
    if (!c.step.endsWith('-seed')) tools += count(events, e => e.kind === 'tool_call');
  }
  for (const r of selected) {
    const path = r.runIds.map(id => byId.get(id));
    const c = path.at(-1);
    assert(path.every(call => call.trial === r.trial && call.repeat === r.repeat && call.answer));
    assert.equal(path[1].runId, r.initialRunId);
    const grade = score(r.trial, c.answer), issues = check(c.answer);
    match(r, { ...grade, issues, ...usage(path), runId: c.runId, promptPath: c.promptPath, eventsPath: c.eventsPath });
    if (r.arm === 'contract' && defect) {
      const value = workload(r.trial).facts[r.defectKey];
      const prompt = files.get(c.promptPath);
      assert.deepEqual(issues, [r.defectKey]);
      if (defect === 'card') {
        assert(files.get(dirname(c.promptPath) + '/card-original.txt').includes(value));
        assert(prompt.includes(r.defectKey + '=null') && !prompt.includes(value));
      } else {
        assert(prompt.includes('Set ' + r.defectKey + ' to null in this reply.'));
        assert(prompt.includes(r.defectKey + '=' + value));
      }
    }
    if (r.arm === 'card') {
      uncheckedWrong += count(grade.wrongKeys, k => !issues.includes(k));
      missing += count(grade.wrongKeys, k => JSON.parse(c.answer)[k] === null);
    }
    if (['repair','retry','ask'].includes(r.arm)) {
      const initial = selected.find(x => x.arm === 'contract' && x.initialRunId === r.initialRunId);
      assert.deepEqual(r.runIds.slice(0, 2), initial.runIds);
      assert.equal(c.step, initial.issues.length ? r.arm : 'contract');
    }
    pass[r.arm] = (pass[r.arm] ?? 0) + Number(grade.pass);
  }
  for (const arm of Object.keys(pass)) assert.equal(count(selected, r => r.arm === arm), n);
  const { inputTokens, outputTokens, costUsd } = usage(steps);
  assert(inputTokens !== null && outputTokens !== null);
  return { n, pass, triggers: count(selected, r => r.arm === 'contract' && r.issues.length),
    extraCalls: count(steps, c => ['repair','retry','ask-source','ask'].includes(c.step)),
    calls: steps.length, tokens: inputTokens + outputTokens, costUsd, tools, lineLengths: unique(lengths),
    ...(defect ? {} : { missing, uncheckedWrong }) };
}

function harness({ rows, files }) {
  const report = JSON.parse(files.get('report.json'));
  assert.equal(rows.length, report.calls);
  const checks = Object.assign({}, ...rows.map(r => r.checks));
  for (const [name, row] of Object.entries(checks)) match(report.checks[name], row);
  const required = Object.entries(report.checks).filter(([, x]) => x.level === '必须').map(([name]) => checks[name]);
  const all = [...Object.values(checks), ...['版本','参数','模型列表'].map(name => report.checks[name])];
  assert.equal(all.length, Object.keys(report.checks).length);
  assert.equal(checks['完整用量'].evidence.costUsd, null);
  const measured = rows.filter(r => r.inputTokens != null && r.outputTokens != null);
  const verdicts = list => Object.fromEntries(['通过','不通过','测不了'].map(v => [v, count(list, x => x.verdict === v)]));
  return { n: all.length, verdicts: verdicts(all), required: verdicts(required), calls: rows.length,
    measured: measured.length, knownTokens: sum(measured, 'inputTokens') + sum(measured, 'outputTokens'),
    costUsd: sum(rows, 'costUsd'), unknown: Object.keys(checks).filter(k => checks[k].verdict === '测不了') };
}

function recall({ rows, files }) {
  const stream = type => lines(files.get(rows.find(r => r.taskType === type).eventsPath));
  const seed = stream('seed');
  const tool = seed.find(e => e.type === 'item.completed' && e.item.type === 'command_execution' && e.item.exit_code === 0);
  const { sample } = JSON.parse(tool.item.aggregated_output);
  const thread = events => events.find(e => e.type === 'thread.started').thread_id;
  const results = {};
  for (const kind of ['fork','resume']) {
    const r = rows.find(x => x.taskType === kind), events = stream(kind);
    const start = events.findIndex(e => e.type === 'turn.started');
    assert(start >= 0 && thread(events) && thread(seed));
    assert.equal(events.at(-1).type, 'turn.completed');
    assert(Object.values(r.checks)[0].evidence.tools);
    assert(!events.slice(start).some(e => e.item?.type === 'error'));
    const message = events.findLast(e => e.type === 'item.completed' && e.item.type === 'agent_message');
    results[kind] = {
      diagnostics: count(events.slice(0,start), e => e.item?.type === 'error'),
      tools: count(events, e => e.item && !['error','reasoning','agent_message'].includes(e.item.type)),
      reused: thread(events) === thread(seed), strategy: r.strategy,
      leaked: sample.some(s => files.get(r.promptPath).includes(s)),
      recalled: message.item.text.trim() === sample.join(kind === 'fork' ? '/' : '+'),
    };
  }
  return { n: Object.keys(results).length, ...results };
}

function fault({ rows, files }) {
  for (const r of rows) {
    assert.equal(r.sandboxAffected, false);
    const dir = r.taskType + '/';
    const graph = JSON.parse(files.get(dir + 'graph.json'));
    const calls = lines(files.get(r.promptPath));
    const children = files.get(dir + 'work/children.log')?.trim().split('\n').length ?? 0;
    match(r, scoreFault(r.taskType, r.arm, graph, calls, files.has(dir + 'work/late.log'), children));
  }
  const valid = rows.filter(r => r.taskType !== 'none');
  const recoverable = valid.filter(r => r.recovered !== null);
  const get = name => valid.find(r => r.taskType === name);
  return { n: valid.length, arm: valid[0].arm, xDone: sum(valid, 'unrelatedDone'), xTotal: sum(valid, 'unrelatedTotal'),
    transientX: get('transient').unrelatedDone, recovered: recoverable.filter(r => r.recovered).map(r => r.taskType),
    recoveryCases: recoverable.length, extraRuns: sum(valid, 'extraRuns'),
    hang: get('hang').runStates, daemon: get('daemon').runStates, lateWrite: get('killserver').lateWrite,
    gaveupDepth: get('gaveup').errorDepth, nullsDepth: get('nulls').errorDepth,
    unexpected: count(rows, r => r.verdict === '意外') };
}

function conflict({ rows, files }) {
  for (const r of rows) {
    const dir = dirname(r.promptPath) + '/';
    const trace = lines(files.get(dir + 'trace.jsonl'));
    const writes = trace.filter(s => s.action === 'write');
    assert.deepEqual(trace.map(s => s.action), ['read','read','write','write']);
    assert.equal(writes.map(s => s.key).join(''), r.order);
    const merged = JSON.parse(files.get(dir + 'final.json'));
    const text = Object.values(merged).join('\n');
    const mergeConflicts = text.match(/^<<<<<<< /gm)?.length ?? 0;
    const lost = [];
    for (const w of writes) {
      assert.equal(JSON.parse(w.content)[w.key], 2);
      if (!new RegExp('"' + w.key + '"\\s*:\\s*2(?=\\s*[,}])').test(merged[w.target])) lost.push(w.key);
    }
    const pools = mergeConflicts ? null : Object.assign({}, ...Object.values(merged).map(JSON.parse));
    const mergedTestPassed = pools && pools.A === 2 && pools.B === 2 && (r.taskType !== 'semantic' || pools.A + pools.B <= 3);
    match(r, { lost, lostChanges: lost.length, mergeConflicts, mergedTestPassed });
  }
  const same = rows.filter(r => ['paragraphs','overwrite'].includes(r.taskType));
  const shared = same.filter(r => r.arm === 'shared'), worktree = same.filter(r => r.arm === 'worktree');
  return { n: shared.length * 2, order: unique(rows.map(r => r.order)), lost: shared.flatMap(r => r.lost),
    worktreeLost: sum(worktree, 'lostChanges'), conflicts: sum(worktree, 'mergeConflicts'),
    done: rows.flatMap(r => r.pointStatuses).filter(s => s === 'done').length,
    warned: count(rows, r => r.trifoldWarned), quotaFailures: count(rows, r => r.taskType === 'semantic' && r.mergedTestPassed === false) };
}

const methods = { natural: b => handoff(b, null), masked: b => handoff(b, 'card'),
  omitted: b => handoff(b, 'answer'), harness, recall, fault, conflict };

function loadBatch(dir, id, spec) {
  keyParts(id);
  const files = readBundle(join(dir, 'batches', id));
  const manifest = files.get('manifest.json');
  if (spec) assert.equal(sha256(manifest), spec.manifestSha256, id + ' manifest SHA-256');
  files.delete('manifest.json');
  const parsed = JSON.parse(manifest);
  assert.deepEqual(metadata(id, files, spec ? spec.repositoryCommit : parsed.repositoryCommit), parsed, id + ' SHA-256 or metadata');
  return { files, rows: lines(files.get('results.jsonl')) };
}

export function verify(dir = here, catalog = JSON.parse(readFileSync(join(dir, 'claims.json'), 'utf8'))) {
  const batches = new Map(), used = new Set(), ids = new Set();
  for (const [id, spec] of Object.entries(catalog.batches)) {
    assert(!catalog.excluded.some(x => x.batches.includes(id)));
    batches.set(id, loadBatch(dir, id, spec));
  }
  const output = [];
  for (const c of catalog.claims) {
    assert(c.id && !ids.has(c.id) && c.text && c.limit && c.batches.length && Object.hasOwn(methods,c.method));
    ids.add(c.id);
    const inputs = c.batches.map(id => {
      assert(batches.has(id), 'Unknown batch');
      used.add(id);
      return batches.get(id);
    });
    assert.equal(new Set(c.batches).size, inputs.length);
    const actual = inputs.map(methods[c.method]);
    // Replays are consistency checks. Never pool repeats as extra independent samples.
    for (const result of actual) assert.deepEqual(result, { ...c.expected, n: c.n }, c.id);
    if (inputs.length > 1) {
      const stable = b => b.rows.map(({ startedAt, endedAt, durationMs, ...rest }) => rest);
      for (const b of inputs.slice(1)) assert.deepEqual(stable(b), stable(inputs[0]), c.id + ' replay');
    }
    output.push([c.id, c.text, actual[0]]);
  }
  assert(ids.size > 0);
  assert.deepEqual(used, new Set(batches.keys()));
  return output;
}

if (import.meta.main) {
  const catalog = JSON.parse(readFileSync(join(here, 'claims.json'), 'utf8'));
  if (process.argv.length === 3) {
    const id = process.argv[2];
    const { files } = loadBatch(here, id, catalog.batches[id]);
    console.log(id, files.size, 'files verified (integrity only)');
  } else {
    assert.equal(process.argv.length, 2, 'Use verify.mjs [benchmark/batch]');
    for (const [id, text, result] of verify(here, catalog)) console.log(id, text, JSON.stringify(result));
  }
}

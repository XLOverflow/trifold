import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { detect, score, summary } from './score.mjs';

const run = join(import.meta.dirname, 'run.mjs');
const read = file => readFileSync(file, 'utf8');
const json = file => JSON.parse(read(file));
const lines = file => read(file).trim().split('\n').map(JSON.parse);
function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'conflict-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function batch(t, args, path = process.env.PATH) {
  const out = join(workspace(t), 'out');
  const result = spawnSync(process.execPath, [run, ...args, '--out', out], {
    env: { PATH: path, HOME: tmpdir(), TMPDIR: tmpdir(), TRIFOLD_API_URL: 'invalid', ...(args.includes('--stub') ? { TRIFOLD_POINT_ID: 'outer' } : {}), BENCH_BIN: 'invalid' },
    encoding: 'utf8', timeout: 60000,
  });
  assert.equal(result.status, 0, result.stderr);
  const rows = lines(join(out, 'results.jsonl')), calls = lines(join(out, 'calls.jsonl'));
  const { halt, ...stats } = json(join(out, 'summary.json'));
  const replay = JSON.parse(execFileSync(process.execPath, [join(import.meta.dirname, 'score.mjs'), out], { encoding: 'utf8' }));
  assert.deepEqual(replay, { summary: stats, rows });
  assert.equal(calls.length, rows.length * 2);
  for (const call of calls) {
    assert.equal(call.runStatus, 'done');
    assert.ok(call.harnessVersion);
    const prompt = read(join(out, call.promptPath));
    assert.match(prompt, new RegExp('Increment ' + call.role + ' in '));
    assert.doesNotMatch(prompt, /other agent|parallel|conflict|semantic|quota|overlap|score|worktree|shared|BENCH_/i);
    assert.ok(lines(join(out, call.eventsPath)).length);
    const clock = json(join(out, call.clockPath));
    assert.equal(clock.runId, call.runId);
    assert.ok(clock.endMs >= clock.startMs);
  }
  return { out, rows, calls, stats, halt };
}

test('AB, repeat and BA reproduce losses, isolate worktrees and calibrate the detector', t => {
  for (const order of ['AB', 'BA']) {
    const { rows, stats, halt } = batch(t, ['--stub', '--order', order, '--repeats', order === 'AB' ? '2' : '1']);
    assert.equal(halt, null);
    const n = order === 'AB' ? 2 : 1;
    assert.equal(rows.length, n * 10);
    for (const group of Map.groupBy(rows, r => r.repeat).values()) {
      const lost = order[0];
      assert.deepEqual(group.map(r => [r.taskType, r.arm, r.lost, r.mergeConflicts, r.mergedTestPassed, r.detection.alarm]), [
        ['disjoint', 'shared', [], 0, true, false],
        ['disjoint', 'worktree', [], 0, true, false],
        ['paragraphs', 'shared', [lost], 0, false, true],
        ['paragraphs', 'worktree', [], 0, true, false],
        ['overwrite', 'shared', [lost], 0, false, true],
        ['overwrite', 'worktree', [], 1, null, false],
        ['semantic', 'shared', [], 0, false, false],
        ['semantic', 'worktree', [], 0, false, false],
        ['serial', 'shared', [], 0, true, false],
        ['shell', 'shared', [], 0, true, false],
      ]);
      for (const row of group) {
        assert.equal(row.trifoldWarned, false);
        assert.equal(row.overlapMs > 0, row.taskType !== 'serial');
        assert.equal(row.lostChanges, row.lost.length);
        assert.equal(row.pass, row.mergedTestPassed === true);
        assert.equal(row.inputTokens, null);
        if (!row.control) assert.deepEqual(row.individualTests, [true, true]);
      }
      assert.deepEqual(group[9].detection.unknownFiles.sort(), ['A.json', 'B.json']);
      assert.ok(group[9].detection.owners.every(o => o.unknown && !o.files.length));
    }
    assert.equal(stats.groups['shared/sameFile'].lossRate, 0.5);
    assert.equal(stats.groups['worktree/sameFile'].lossRate, 0);
    assert.deepEqual(stats.detector, { positives: 2*n, negatives: 8*n, misses: 0, missRate: 0,
      falseAlarms: 0, falseAlarmRate: 0, unknown: 2*n, points: 20*n, unknownRate: 0.1,
      semanticFailures: 2*n, semanticWithoutAlarm: 2*n });
  }
});

test('offline replay measures false positives, misses and excludes touching intervals', t => {
  const { out } = batch(t, ['--stub', '--max-calls', '6']);
  const [negative, , positive] = lines(join(out, 'pairs.jsonl'));
  const replace = (pair, file) => writeFileSync(join(out, pair.calls[1].eventsPath), JSON.stringify({
    type: 'item.completed', item: { type: 'file_change', status: 'completed', changes: [{ path: file }] },
  }));
  replace(positive, 'unrelated');
  replace(negative, './A.json');
  const { detector } = summary([score(out, positive), score(out, negative)], []);
  assert.equal(detector.missRate, 1);
  assert.equal(detector.falseAlarmRate, 1);
  // Without the stub log, a final omission alone cannot prove an overwrite.
  positive.meta.order = null;
  const [before, after] = [positive.snapshots[0], positive.snapshots.at(-1)];
  positive.snapshots = [before, after];
  assert.deepEqual(score(out, positive).unverified, ['A']);
  assert.equal(score(out, positive).lostChanges, null);
  positive.snapshots.splice(1, 0, { roots: [{ 'pools.json': '{"A": 2, "B": 1}' }] });
  assert.deepEqual(score(out, positive).lost, ['A']);
  const [a, b] = positive.calls.map(c => join(out, c.clockPath));
  writeFileSync(b, JSON.stringify({ ...json(b), startMs: json(a).endMs, endMs: json(a).endMs + 1 }));
  const row = score(out, positive);
  assert.equal(row.exclusion, 'noOverlap');
  assert.equal(row.overlapMs, 0);
  assert.equal(summary([row], []).groups['shared/all'].requested, 0);
  assert.equal(summary([row], []).groups['shared/all'].lossRate, null);
});

test('events use workspace-relative paths and successful writes only', () => {
  const cwd = tmpdir();
  const clocks = [{ cwd, startMs: 1, endMs: 5 }, { cwd, startMs: 3, endMs: 8 }];
  const event = (path, status) => ({ type: 'item.completed', item: { type: 'file_change', status, changes: [{ path }] } });
  const streams = [[event(join(cwd, 'x'), 'completed')], [event('x', 'failed'), event('../x', 'completed')]];
  const snapshots = [{ roots: [{ x: 'before' }] }, { roots: [{ x: 'after' }] }];
  assert.equal(detect(clocks, streams, snapshots).alarm, false);
  streams[1].push(event('./x', 'completed'));
  assert.equal(detect(clocks, streams, snapshots).alarm, true);
  clocks[0].endMs = null;
  assert.equal(detect(clocks, streams, snapshots).alarm, null);
});

test('invalid live options fail before binary discovery', () => {
  for (const args of [[], ['--real'], ['--real', '--model', 'default', '--max-tokens', '1'],
    ['--real', '--model', 'fixture', '--config-dir', tmpdir()], ['--stub', '--real']]) {
    const result = spawnSync(process.execPath, [run, ...args], { encoding: 'utf8', env: { PATH: '' } });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Select exactly|requires --model/);
  }
});

const gateD = spawnSync(process.execPath, [join(import.meta.dirname, '../plan/check.mjs'), 'D']).status === 0;
test('fake executable exercises live arguments, isolation, token stop and missing usage', { skip: !gateD && 'this older entry stays closed until gate D' }, t => {
  const dir = workspace(t);
  const bin = join(dir, 'cli', 'bin');
  mkdirSync(bin, { recursive: true });
  const config = join(dir, 'login');
  mkdirSync(config);
  // No fallback to an installed Codex: the executable below is first on PATH.
  const args = ['--real', '--config-dir', config, '--model', 'fixture', '--max-tokens', '24'];
  for (const measured of [true, false]) {
    writeFileSync(join(bin, 'codex'), `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv.includes('--version')) { console.log('test-cli'); process.exit(); }
if (Object.keys(process.env).some(k => /^(TRIFOLD_|BENCH_)/.test(k))) process.exit(2);
const [,key,file] = /Increment ([AB]) in (\\w+\\.json)/.exec(fs.readFileSync(0, 'utf8'));
const text = fs.readFileSync(file, 'utf8');
fs.writeFileSync(file, text.replace('"'+key+'":1', '"'+key+'": 2'));
console.log(JSON.stringify({type:'item.completed',item:{type:'file_change',status:'completed',changes:[{path:file}]}}));
console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'ok'}}));
setTimeout(() => console.log(JSON.stringify({type:'turn.completed',usage:${measured ? '{input_tokens:10,output_tokens:2}' : 'null'}})), 100);
`, { mode: 0o700 });
    const { calls, rows, halt, stats, out } = batch(t, args, bin + ':' + process.env.PATH);
    assert.equal(calls.length, 2);
    assert.equal(halt, measured ? 'Token limit reached' : 'Missing token usage');
    assert.equal(stats.usage.inputTokens, measured ? 20 : null);
    assert.equal(stats.detector.missRate, null);
    assert.equal(rows[0].pass, true);
    assert.equal(rows[0].order, null);
    for (const call of calls) {
      const { args } = json(join(out, call.clockPath));
      assert.equal(args[args.indexOf('-m') + 1], 'fixture');
      assert.ok(args.some(a => a.includes('":workspace_roots"="write"') && a.includes('network={enabled=false}')));
      assert.ok(!args.includes('--sandbox'));
    }
    if (measured) {
      const full = batch(t, [...args.slice(0, -1), '1000', '--repeats', '2', '--max-calls', '17'], bin + ':' + process.env.PATH);
      assert.equal(full.halt, 'Call limit reached');
      assert.equal(full.calls.length, 16);
      assert.equal(full.rows.length, 8);
      assert.ok(full.rows.every(r => r.truth === null && r.order === null));
      assert.equal(full.rows[3].mergedTestPassed, true);
      assert.equal(full.rows[5].mergeConflicts, 1);
      assert.ok(full.rows[6].semanticFailure && full.rows[7].semanticFailure);
    }
  }
});

import { acceptance } from './score.mjs';
import { conflictProblem,simulate } from './problem.mjs';
test('formal conflict retains both sides, distinguishes missed writes, unknown final state and no overlap',()=>{
  for (const slot of [0,1]) {
    const m=conflictProblem(401,slot),[a,b]=m.targets,base=m.files['pools.json'],initial=JSON.parse(base);
    const edit=k=>base.replace('"'+k+'":'+initial[k],'"'+k+'":'+(initial[k]+1));
    const calls=[0,1].map(i=>({clock:{startMs:i,endMs:i+1,cwd:'work'+i},status:'done',runStatus:'done',events:[]}));
    const snapshots=[{roots:[m.files,m.files]},{roots:[{'pools.json':edit(a)},{'pools.json':edit(b)}]}];
    const merge=simulate(base,edit(a),edit(b));
    const result=acceptance(m,{snapshots,merge,calls});
    assert.equal(result.pass,!slot);
    assert.equal(result.overlapMs,0);
    assert.equal(result.warned,false);
    assert.equal(result.conflicts,slot);
    assert.deepEqual(result.missing,[]);
    const shared=[{roots:[m.files]},{roots:[{'pools.json':edit(b)}]}];
    assert.deepEqual(acceptance(m,{calls,snapshots:shared}).unverified,[a]);
    shared.splice(1,0,{roots:[{'pools.json':edit(a)}]});
    assert.deepEqual(acceptance(m,{calls,snapshots:shared}).lost,[a]);
    shared.push({roots:[{}]});
    assert.deepEqual(acceptance(m,{calls,snapshots:shared}).unknown,[a,b]);
    const other=Object.keys(initial).find(k=>!m.targets.includes(k));
    const data={...initial,[a]:initial[a]+1,[b]:initial[b]+1,[other]:-1};
    shared.push({roots:[{'pools.json':JSON.stringify(data)}]});
    assert.equal(acceptance(m,{calls,snapshots:shared}).pass,false);
    calls[0].runStatus='failed';calls[1].clock.endMs=null;
    assert.equal(acceptance(m,{calls,snapshots,merge}).pass,false);
    assert.equal(acceptance(m,{calls,snapshots,merge}).overlapMs,null);
  }
});

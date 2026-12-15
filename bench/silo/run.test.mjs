import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { check, needed } from './check.mjs';
import { generate, gradeCard, gradeAnswer, other, sides, types } from './problem.mjs';
import { inspect, replay } from './score.mjs';

const read = file => readFileSync(file, 'utf8');
const json = file => JSON.parse(read(file));
const lines = file => read(file).split('\n').filter(Boolean).map(JSON.parse);
const here = import.meta.dirname;
const sum = values => values.reduce((a, b) => a + b, 0);

test('independently enumerate every allowed seed, reject tied maxima and verify sufficient cards', () => {
  for (let trial = 1; trial <= 460; trial++) {
    if (trial === 300 || (trial > 303 && trial < 401)) continue;
    for (const type of types) {
      const p = generate(trial, type);
      const { data, question: q } = p;
      const stations = [...data.A, ...data.B].map(sum);
      let scores;
      if (type === 'total') scores = [sum(stations)];
      if (type === 'boundary') {
        scores = [];
        for (let i = 0; i < 12; i++) if (i + q.width > 12) scores.push(sum(stations.slice(i, i + q.width)));
      }
      if (type === 'select') {
        const open = q.hours.flatMap(([a, b], i) => a <= 12 && 12 < b ? [i + 1] : []);
        assert.equal(open.length, 5);
        assert.equal(new Set(q.selected).size, 3);
        assert.ok(q.selected.every(k => open.includes(k)));
        scores = q.selected.map(k => stations[k - 1] + stations[k + 11]);
      }
      assert.equal(p.expected, Math.max(...scores));
      assert.equal(scores.filter(n => n === p.expected).length, 1);
      for (const sender of sides) {
        const pairs = needed(q, sender).map(k => [k, p.values[sender][k]]);
        const card = gradeCard(p, sender, JSON.stringify(pairs));
        assert.deepEqual(card.missing, []);
        const answer = gradeAnswer(p, other(sender), String(p.expected), card);
        assert.equal(answer.calculationError, false);
      }
    }
  }
});

test('visible checker rejects raw data, duplicates, bad shapes, excess pairs and nulls without grading numbers', () => {
  const p = generate(1, 'total');
  for (const text of ['not json', JSON.stringify(p.data.A), '[[0,null]]', '[[0,1500],[0,1600]]',
    '[[0,"1500"]]', '[[0,1000],[1,100],[2,100],[3,100],[4,100],[5,100]]']) {
    assert.deepEqual(check(text, [0]).missing, [0]);
  }
  const wrong = gradeCard(p, 'A', JSON.stringify([[0, p.values.A[0] + 1]]));
  assert.deepEqual(wrong.missing, []);
  assert.deepEqual(wrong.wrong, [0]);
  assert.equal(gradeAnswer(p, 'B', String(p.expected + 1), wrong).calculationError, false);
  assert.equal(gradeAnswer(p, 'B', String(p.expected + 2), wrong).calculationError, true);
  assert.equal(gradeAnswer(p, 'B', 'null', wrong).calculationError, null);
  assert.equal(gradeAnswer(p, 'B', '123', gradeCard(p, 'A', '[]')).calculationError, null);
  for (const text of ['null', 'false', '"'+p.expected+'"', '['+p.expected+']', 'bad']) {
    assert.equal(gradeAnswer(p, 'solo', text).pass, false);
  }
  assert.doesNotMatch(read(join(here, 'check.mjs')), /\b(import(?!\.meta)|require|generate|expected|process\.env)\b/);
  for (const file of ['check.mjs', 'stub.mjs']) {
    const probe = spawnSync(process.execPath, ['--permission', '--allow-fs-read=' + join(here, file),
      '-e', "require('node:fs').readFileSync(process.argv[1])", join(here, 'problem.mjs')], { encoding: 'utf8', env: {} });
    assert.match(probe.stderr, /ERR_ACCESS_DENIED/);
  }
});

test('tool events or unknown envelopes invalidate evidence, startup diagnostics do not', () => {
  const event = type => JSON.stringify({ type: 'item.completed', item: { type } });
  for (const type of ['command_execution', 'web_search', 'mcp_tool_call', 'collab_tool_call', 'unrecognized']) {
    assert.deepEqual(inspect(event(type)).suspect, [type]);
  }
  assert.deepEqual(inspect(event('error')).suspect, []);
  assert.equal(inspect('bad').inputTokens, null);
  assert.equal(inspect('{}').suspect.length, 1);
});

function run(t, ...flags) {
  const dir = mkdtempSync(join(tmpdir(), 'silo-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const out = join(dir, 'batch');
  const child = spawnSync(process.execPath, [join(here, 'run.mjs'), ...flags, '--out', out], {
    timeout: 60000, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: dir, TRIFOLD_PORT: 'invalid',
      TRIFOLD_DATA_DIR: '/dev/null', TRIFOLD_API_URL: 'invalid', TRIFOLD_CODEX_BIN: '/dev/null' },
  });
  assert.ifError(child.error);
  return { out, child };
}

test('actual snapshot, two-way L0 handoff, one-sided repair, no shard in graph, exact offline replay', t => {
  const { child, out } = run(t, '--stub');
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /Planned calls: 27 to 39/);
  assert.notEqual(json(join(out, 'manifest.json')).port, 4319);
  const { calls, rows, summary } = replay(out);
  assert.deepEqual(calls, lines(join(out, 'calls.jsonl')));
  assert.deepEqual(rows, lines(join(out, 'results.jsonl')));
  assert.deepEqual(summary, json(join(out, 'summary.json')));
  assert.equal(summary.halt, null);
  assert.equal(summary.calls, 29);
  assert.equal(summary.usage.inputTokens, 290);
  assert.equal(summary.usage.costUsd, null);
  assert.equal(rows.length, 12);
  const db = new DatabaseSync(join(out, 'data/trifold.sqlite'), { readOnly: true });
  const graph = JSON.stringify(db.prepare('SELECT * FROM runs').all());
  db.close();
  for (const c of calls) {
    const p = generate(c.trial, c.taskType);
    const prompt = read(join(out, c.promptPath));
    assert.ok(c.isolated && c.harnessVersion && c.grade);
    assert.ok(read(join(out, c.eventsPath)).includes('turn.completed'));
    const args = json(join(out, dirname(c.promptPath), 'args.json'));
    for (const f of ['shell_tool', 'unified_exec', 'multi_agent']) assert.equal(args[args.indexOf(f) - 1], '--disable');
    assert.ok(args.includes('--ephemeral') && args.includes('mcp_servers={}'));
    for (const side of sides) {
      const raw = JSON.stringify(p.data[side]);
      assert.ok(!graph.includes(raw));
      assert.equal(prompt.includes(raw), side === c.side || c.side === 'solo');
    }
    if (c.step === 'answer' && c.side !== 'solo') {
      const source = calls.find(x => x.runId === c.sourceId);
      assert.equal(source.side, other(c.side));
      assert.equal(prompt.match(/^upstream \|/gm)?.length, 1);
    }
    if (c.step === 'card') {
      assert.equal(prompt.includes('Checklist:'), c.arm === 'contract');
      assert.doesNotMatch(prompt, /audited label in|exactly \d+ consecutive|receiver is missing/);
    }
  }
  for (const taskType of types) {
    const { free, contract, ask, solo } = Object.fromEntries(rows.filter(r => r.taskType === taskType).map(r => [r.arm, r]));
    assert.equal(solo.pass, true);
    assert.equal(solo.details.length, 1);
    assert.equal(contract.pass, false);
    assert.equal(free.details.length, 2);
    assert.deepEqual(ask.runIds.slice(0, 4), contract.runIds);
    if (taskType === 'select') {
      assert.equal(ask.pass, true);
      assert.deepEqual(ask.asked, ['A']);
      assert.equal(ask.runIds.length, 6);
      assert.equal(ask.details[0].answerId, contract.details[0].answerId);
      assert.ok(contract.details[1].card.missing.length);
      assert.equal(contract.details[1].calculationError, null);
      assert.ok(contract.details[1].abstained);
    } else {
      assert.deepEqual(ask.runIds, contract.runIds);
      assert.equal(contract.details.filter(d => d.pass).length, 1);
      if (taskType === 'boundary') {
        assert.deepEqual(contract.details[0].card.wrong, [1]);
        assert.equal(contract.details[0].calculationError, false);
      } else assert.equal(contract.details[1].calculationError, true);
    }
  }
  // Prove replay reads underlying events, not saved grades.
  const last = calls.at(-1);
  const path = join(out, last.eventsPath);
  writeFileSync(path, read(path).replace('"text":"' + last.message + '"', '"text":"null"'));
  assert.equal(replay(out).rows.at(-1).pass, false);
});

test('call/token limits stop at the boundary, incomplete pairs have no result', t => {
  for (const [flag, cap, n] of [['--max-calls', '3', 3], ['--max-tokens', '48', 4]]) {
    const { child, out } = run(t, '--stub', flag, cap);
    assert.equal(child.status, 1);
    const { calls, rows, summary } = replay(out);
    assert.equal(calls.length, n);
    assert.equal(rows.length, n === 4 ? 1 : 0);
    assert.match(summary.halt, /limit reached/);
  }
});

test('real launch fails before any probe without explicit model and budget', t => {
  for (const flags of [[], ['--real'], ['--real', '--max-tokens', '50'], ['--real', '--model', 'default', '--max-tokens', '50'],
    ['--stub', '--real'], ['--stub', '--first', '300']]) {
    const { child } = run(t, ...flags);
    assert.equal(child.status, 1);
    assert.match(child.stderr, /Choose --stub|--max-tokens|--model|Invalid trial/);
  }
});

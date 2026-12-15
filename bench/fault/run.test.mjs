import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

function batch(arm) {
  const stdout = execFileSync(process.execPath, [join(import.meta.dirname, 'run.mjs'), '--subject', 'subjects/' + arm, '--stub'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  const dir = stdout.split('\n')[0];
  console.log(dir);
  const read = name => readFileSync(join(dir, name), 'utf8').trim().split('\n').map(JSON.parse);
  const rows = read('results.jsonl');
  assert.equal(new Set(rows.map(r => r.taskType)).size, 11);
  for (const r of rows) {
    assert.equal(r.arm, arm);
    assert.notEqual(r.verdict, '意外');
    const events = read(r.eventsPath);
    for (const call of read(r.promptPath)) {
      assert.ok(call.prompt.length && events.some(e => e.runId === call.run));
    }
  }
  const summary = JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8'));
  assert.equal(summary.runs, 10 - summary.excludedBySandbox.length);
  assert.equal(summary.maxErrorDepth, 2);
  return rows.map(({ startedAt, endedAt, durationMs, ...result }) => result);
}

test('main repeats exactly except timestamps and duration; PR #21 resumes the same session once on 429', () => {
  const first = batch('main');
  assert.deepEqual(batch('main'), first);
  const pr = batch('pr21');
  const rate = rows => rows.find(r => r.taskType === 'transient');
  assert.equal(rate(first).recovered, false);
  assert.equal(rate(pr).recovered, true);
  assert.equal(rate(pr).extraRuns, 1);
  assert.equal(rate(pr).unrelatedRate, 1);
});

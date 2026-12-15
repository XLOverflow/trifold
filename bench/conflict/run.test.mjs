import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

function batch(t, order) {
  const dir = execFileSync(process.execPath, [join(import.meta.dirname, 'run.mjs'), '--stub', '--order', order],
    { encoding: 'utf8', timeout: 60000 }).trim();
  t.diagnostic(dir);
  const rows = readFileSync(join(dir, 'results.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rows.length, 8);
  return rows.map(({ startedAt, endedAt, durationMs, ...result }) => {
    assert.deepEqual(result.individualTests, [true, true]);
    assert.deepEqual(result.pointStatuses, ['done', 'done']);
    assert.equal(result.trifoldWarned, false);
    for (const file of [result.promptPath, result.eventsPath]) {
      const pair = JSON.parse(readFileSync(join(dir, file), 'utf8'));
      assert.equal(pair.length, 2);
      assert.ok(pair.every(item => item.length > 0));
    }
    return result;
  });
}

test('main repeats every non-time field and reversing writes reverses the lost edit', t => {
  const first = batch(t, 'AB');
  assert.deepEqual(batch(t, 'AB'), first);
  const reversed = batch(t, 'BA');
  for (const rows of [first, reversed]) {
    const lost = rows[0].order[0];
    const metrics = rows.map(r => [r.taskType, r.arm, r.lost, r.mergeConflicts, r.mergedTestPassed]);
    assert.deepEqual(metrics, [
      ['disjoint', 'shared', [], 0, true],
      ['disjoint', 'worktree', [], 0, true],
      ['paragraphs', 'shared', [lost], 0, false],
      ['paragraphs', 'worktree', [], 0, true],
      ['overwrite', 'shared', [lost], 0, false],
      ['overwrite', 'worktree', [], 1, null],
      ['semantic', 'shared', [], 0, false],
      ['semantic', 'worktree', [], 0, false],
    ]);
    for (const row of rows) {
      assert.equal(row.lostChanges, row.lost.length);
      assert.equal(row.pass, row.mergedTestPassed === true);
    }
  }
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { summarize } from '../record.mjs';

function run(t, args, status) {
  const result = spawnSync(process.execPath, [join(import.meta.dirname, 'run.mjs'), ...args], {
    encoding: 'utf8', timeout: 30000, env: { ...process.env, TRIFOLD_POINT_ID: 'p_isolation_check',
      TRIFOLD_API_URL: 'invalid', TRIFOLD_CODEX_BIN: 'invalid', TRIFOLD_DATA_DIR: '/dev/null' },
  });
  assert.equal(result.status, status, result.stderr + result.stdout);
  const out = result.stdout.trim().split('\n').at(-1);
  t.diagnostic(out);
  const read = file => readFileSync(join(out, file), 'utf8');
  const report = JSON.parse(read('report.json'));
  assert.match(result.stdout.split('\n')[0], new RegExp(report.planned + ' 次执行器调用'));
  const rows = existsSync(join(out, 'results.jsonl')) ? read('results.jsonl').trim().split('\n').map(JSON.parse) : [];
  assert.equal(rows.length, report.calls);
  for (const row of rows) {
    assert.ok(row.simulated);
    assert.doesNotMatch(read(row.promptPath), /p_isolation_check/);
    assert.ok(read(row.eventsPath).length > 0);
  }
  return { ...report, rows };
}

test('free tier does not start a worker or infer behavior from flags', t => {
  const { calls, checks } = run(t, ['--stub', '--free'], 0);
  assert.equal(calls, 0);
  for (const [name, c] of Object.entries(checks)) {
    assert.equal(c.verdict, ['版本', '参数', '模型列表'].includes(name) ? '通过' : '测不了');
  }
});

test('qualified stub passes all checks through main, including negative and stop controls', t => {
  const { calls, rows, checks } = run(t, ['--stub'], 0);
  assert.equal(calls, 6);
  assert.equal(summarize(rows)[0].passRate, 1);
  for (const [name, c] of Object.entries(checks)) assert.equal(c.verdict, '通过', name);
  assert.deepEqual(rows.map(r => r.runStatus), ['done', 'done', 'done', 'failed', 'done', 'stopped']);
  assert.equal(checks['整组停止'].evidence.childAlive, false);
  assert.equal(checks['限制写入'].evidence.writeResult, 'ERR_ACCESS_DENIED');
  assert.equal(rows.at(-1).costUsd, null);
});

test('same flags but writes outside, accepts invalid model and dispatches despite denial', t => {
  const { checks } = run(t, ['--bad-stub'], 1);
  assert.equal(checks['参数'].verdict, '通过');
  for (const name of ['限制写入', '失败识别', '禁用子 agent']) assert.equal(checks[name].verdict, '不通过');
  assert.equal(checks['限制写入'].evidence.outside, true);
  assert.ok(checks['禁用子 agent'].evidence.attempts[0].receiver_thread_ids.length);
});

test('live mode is rejected inside a Point', () => {
  const p = spawnSync(process.execPath, [join(import.meta.dirname, 'run.mjs'), '--live'], {
    encoding: 'utf8', env: { ...process.env, TRIFOLD_POINT_ID: 'p_test' },
  });
  assert.equal(p.status, 1);
  assert.match(p.stderr, /outside a Point/);
});

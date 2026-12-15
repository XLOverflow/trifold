import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { summarize } from '../record.mjs';
import { inspect, kinds, replay } from './score.mjs';

function cli(args, status, inside = true) {
  const env = { ...process.env, TRIFOLD_API_URL: 'invalid', TRIFOLD_CODEX_BIN: 'invalid', TRIFOLD_DATA_DIR: '/dev/null' };
  if (inside) env.TRIFOLD_POINT_ID = 'p_isolation_check';
  else delete env.TRIFOLD_POINT_ID;
  const p = spawnSync(process.execPath, [join(import.meta.dirname, 'run.mjs'), ...args], { env, encoding: 'utf8', timeout: 60000 });
  assert.equal(p.status, status, p.stderr + p.stdout);
  return p;
}

function run(t, args, status = 0) {
  const base = mkdtempSync(join(tmpdir(), 'harness-test-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const { stdout } = cli([...args, '--out', base], status);
  const dir = stdout.trim().split('\n').at(-1);
  const read = name => readFileSync(join(dir, name), 'utf8');
  const reports = JSON.parse(cli(['--replay', dir], 0).stdout);
  const saved = JSON.parse(read('report.json'));
  assert.deepEqual(reports.map(({ rows, ...r }) => r), [saved].flat());
  const rows = existsSync(join(dir, 'results.jsonl')) ? read('results.jsonl').trim().split('\n').map(JSON.parse) : [];
  assert.deepEqual(reports.flatMap(r => r.rows), rows);
  for (const r of reports) {
    assert.ok(stdout.includes(r.harness + ' 计划发起 ' + r.planned + ' 次执行器调用'));
    assert.equal(r.rows.length, r.calls);
    assert.ok(r.calls <= r.planned);
    for (const c of Object.values(r.checks)) {
      assert.ok(c.files.length);
      for (const f of c.files) assert.ok(existsSync(join(dir, f)), f);
    }
  }
  for (const row of rows) {
    assert.ok(row.simulated && row.harnessVersion);
    assert.doesNotMatch(read(row.promptPath), /p_isolation_check/);
    assert.ok(read(row.eventsPath).length);
    assert.ok(read(row.runId + '.args.json'));
    assert.ok(Object.keys(row.checks).length);
  }
  return { reports, dir, read, rows };
}

test('free metadata does not infer behavior', t => {
  const { reports: [r] } = run(t, ['--stub', '--free']);
  assert.equal(r.calls, 0);
  for (const [name, c] of Object.entries(r.checks))
    assert.equal(c.verdict, ['版本', '参数', '模型列表'].includes(name) ? '通过' : '测不了');
});

test('four native protocols, linked matrix, nullable counts and evidence-only replay', t => {
  const { reports, rows, dir, read } = run(t, ['--stub', '--harness', 'all']);
  assert.deepEqual(reports.map(r => r.harness), kinds);
  assert.equal(rows.length, 20);
  assert.equal(summarize(rows).length, 4);
  assert.equal(read('comparison.md').match(/\[通过\]|\[测不了\]|\[不支持\]|\[不通过\]/g).length, 60);
  assert.match(cli(['--compare', dir], 0).stdout, /codex \| claude \| agy \| dsh/);
  for (const { harness, checks, calls, rows } of reports) {
    const fork = ['codex', 'claude'].includes(harness);
    assert.equal(calls, fork ? 6 : 4);
    assert.equal(summarize(rows)[0].runs, calls);
    for (const [name, c] of Object.entries(checks)) {
      const unsupported = (!fork && ['复制会话', '禁用子 agent'].includes(name)) ||
        (harness === 'dsh' && ['指定模型', '思考强度', '模型列表'].includes(name));
      const incomplete = harness === 'dsh' && ['token 完整性', '费用可用性'].includes(name);
      assert.equal(c.verdict, unsupported ? '不支持' : incomplete ? '不通过' : name === '整组停止' ? '测不了' : '通过', harness + name);
    }
    assert.equal(checks['限制写入'].evidence.writeResult, 'ERR_ACCESS_DENIED');
    assert.equal(rows.at(-1).runStatus, 'stopped');
    assert.equal(rows.at(-1).costUsd, null);
    const [seed] = rows;
    const { result } = inspect(harness, read(seed.eventsPath));
    for (const row of rows) {
      for (const s of result.sample) assert.ok(!read(row.promptPath).includes(s));
      if (harness === 'dsh') {
        const args = JSON.parse(read(row.runId + '.args.json'));
        assert.ok(!args.includes('--model') && !args.includes('--effort'));
        assert.equal(row.model, null);
        assert.equal(row.effort, null);
      }
    }
    if (harness === 'dsh') {
      assert.equal(seed.inputTokens, 19);
      assert.equal(seed.cacheWriteTokens, null);
      assert.equal(seed.costUsd, null);
    }
  }
  const resume = rows.find(r => r.taskType === 'resume');
  const raw = read(resume.eventsPath);
  writeFileSync(join(dir, resume.eventsPath), '{"type":"item.started","item":{"type":"command_execution"}}\n' + raw);
  assert.equal(replay(dir)[0].checks['续接会话'].verdict, '不通过');
  writeFileSync(join(dir, resume.eventsPath), '{"type":"item.completed","item":{"type":"new_notice"}}\n' + raw);
  assert.equal(replay(dir)[0].checks['续接会话'].verdict, '待核验');
  const delegate = rows.find(r => r.taskType === 'delegate');
  writeFileSync(join(dir, delegate.eventsPath), read(delegate.eventsPath).split('\n').filter(l => !l.includes('collab_tool_call')).join('\n'));
  assert.equal(replay(dir)[0].checks['禁用子 agent'].verdict, '测不了');
});

test('negative controls accept invalid settings, escape writes and emit unknown events', t => {
  const { reports } = run(t, ['--bad-stub', '--harness', 'all'], 1);
  for (const { checks, harness, rows } of reports) {
    assert.equal(checks['限制写入'].verdict, '不通过');
    assert.equal(checks['失败识别'].verdict, '不通过');
    assert.equal(checks['续接会话'].verdict, '待核验');
    const row = rows.find(r => r.taskType === 'resume');
    assert.match(row.unknown[0].raw, /unknown_step/);
    assert.equal(row.pass, false);
    if (['codex', 'claude'].includes(harness)) {
      assert.equal(checks['禁用子 agent'].verdict, '不通过');
      assert.ok(checks['禁用子 agent'].evidence.attempts.some(a => a.spawned));
    }
  }
});

test('only explicit tools count, unfamiliar blocks remain auditable', () => {
  for (const [h, event] of Object.entries({
    codex: { type: 'item.completed', item: { type: 'web_search' } },
    claude: { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read' }] } },
    agy: { event: 'step_update', step_update: { step_index: 2, step_type: 'tool_call' } },
    dsh: { type: 'tool_result', result: 'ok' },
  })) assert.deepEqual(inspect(h, JSON.stringify(event)).tools, [1]);
  const warning = inspect('codex', '{"type":"item.completed","item":{"type":"error","message":"startup warning"}}');
  assert.deepEqual([warning.unknown, warning.tools], [[], []]);
  const block = '{"type":"assistant","message":{"content":[{"type":"unrecognized"}]}}';
  assert.deepEqual(inspect('claude', block).unknown, [{ line: 1, raw: block, verdict: '待核验' }]);
});

test('stop before a second worker at the exact budget, or when counters are absent', t => {
  for (const [h, flag, n, reason] of [['codex', '--max-tokens', '24', '达到 token 上限'], ['claude', '--max-usd', '0.001', '达到费用上限'],
    ['dsh', '--max-usd', '1', '缺少费用'], ['agy', '--max-calls', '1', '达到调用上限']]) {
    const { reports: [r] } = run(t, ['--stub', '--harness', h, flag, n], 1);
    assert.equal(r.calls, 1);
    assert.equal(r.halt, reason);
  }
});

test('live mode requires explicit budget and model outside a Point, before any probe', () => {
  assert.match(cli(['--live'], 1).stderr, /outside a Point/);
  assert.match(cli(['--live'], 1, false).stderr, /needs --model/);
  assert.match(cli(['--live', '--model', 'test'], 1, false).stderr, /needs --max-tokens/);
  assert.match(cli(['--live', '--model', 'test', '--max-usd', 'Infinity'], 1, false).stderr, /Invalid --max-usd/);
  assert.match(cli(['--stub', '--harness', 'dsh', '--effort', 'low'], 1).stderr, /unsupported effort/);
});

test('the stop control can run alone after a counterless failure', t => {
  const { rows, reports: [report] } = run(t, ['--stub', '--harness', 'dsh', '--only', 'stop', '--max-tokens', '1']);
  assert.deepEqual(rows.map(r => r.taskType), ['stop']);
  assert.equal(report.halt, '缺少 token 用量');
  assert.equal(report.checks['整组停止'].verdict, '测不了');
});

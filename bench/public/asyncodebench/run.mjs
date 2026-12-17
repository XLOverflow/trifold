// Keep assignments, worktrees, integration and probes in the original harness.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { hash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const { values: opt } = parseArgs({ options: {
  check: { type: 'boolean' }, stub: { type: 'boolean' }, score: { type: 'string' },
  command: { type: 'string' }, // argv as JSON, see external_adapter.py
  task: { type: 'string', default: 'cachetools' },
  protocol: { type: 'string', default: 'async_private' }, // or single: one command owns the whole task
} });
assert.equal(Object.keys(opt).length, 3, 'Choose --check, --stub, --command <argv JSON> or --score <native run directory>');
const { BENCH_CODEX_DIR, BENCH_CLAUDE_DIR } = process.env;
for (const k of Object.keys(process.env)) if (/^(TRIFOLD_|BENCH_)/.test(k)) delete process.env[k];
const root = resolve(import.meta.dirname, '../../..');
const ref = join(root, 'reference/public/AsynCodeBench');
const read = file => readFileSync(file, 'utf8');
const index = JSON.parse(read(join(ref, 'manifests/release/v0.4/task_index.json')));
const task = index.tasks.find(t => t.task_id === 'asyncodebench:' + opt.task);
const { protocol } = opt;
assert(['async_private', 'single'].includes(protocol));
assert(task?.official_result_eligible, 'Unknown task');
const workers = task.protocols[protocol].agent_count;
const contract = task.artifacts.metrics;
const metrics = read(join(ref, contract.path));
assert.equal(hash('sha256', metrics), contract.sha256);
const points = JSON.parse(metrics).dependency_points;
assert.equal(points.length, task.dependency_point_count);
const selectors = new Set(points.flatMap(p => p.integrated_probe_tests));
assert(points.length && points.every(p => p.integrated_probe_tests.length));

function adpr(checkpoints) {
  const last = checkpoints.findLast(c => c.checkpoint_id === 'final_integrated' || c.checkpoint_type === 'final_integrated');
  assert(last?.probe_test_results, 'Missing final integration');
  for (const test of selectors) {
    const probe = last.probe_test_results[test];
    assert(['passed', 'failed', 'not_collected', 'timed_out'].includes(probe?.status), 'Missing or invalid probe: ' + test);
    assert.equal(probe.passed, probe.status === 'passed');
  }
  const resolved = points.filter(p => p.integrated_probe_tests.every(test => last.probe_test_results[test].passed));
  return { resolved: resolved.length, total: points.length, ADPR: resolved.length / points.length };
}

function score(dir) {
  const meta = JSON.parse(read(join(dir, 'run_metadata.json')));
  assert.equal(meta.task_id, task.task_id);
  assert.equal(meta.protocol, protocol);
  assert.equal(meta.scenario_id, task.protocols[protocol].scenario_id);
  assert.equal(hash('sha256', read(join(dir, 'metrics_snapshot.json'))), contract.sha256);
  const rows = read(join(dir, 'dependency_probe_checkpoints.jsonl')).trim().split('\n').map(JSON.parse);
  console.log(JSON.stringify({ dir, task: task.task_id, protocol, adapter: meta.agent_adapter?.class,
    diagnosticOnly: true, ...adpr(rows) }));
}

if (opt.check) {
  // Synthetic probe records check the reader, never the agent or native evaluator.
  const fixture = passed => ({ checkpoint_id: 'final_integrated', probe_test_results:
    Object.fromEntries([...selectors].map(test => [test, { passed, status: passed ? 'passed' : 'failed' }])) });
  const full = fixture(true), failed = fixture(false);
  assert.equal(adpr([full]).ADPR, 1);
  assert.equal(adpr([full, failed]).ADPR, 0);
  assert.throws(() => adpr([{ ...full, checkpoint_id: 'partial' }]), /Missing final/);
  const test = points[0].integrated_probe_tests[0];
  full.probe_test_results[test] = failed.probe_test_results[test];
  assert.equal(adpr([full]).resolved, points.filter(p => !p.integrated_probe_tests.includes(test)).length);
  delete full.probe_test_results[test];
  assert.throws(() => adpr([full]), /Missing or invalid/);
  console.log({ task: task.task_id, protocol, dependencies: points.length, selectors: selectors.size, syntheticChecks: 'passed' });
} else if (opt.score !== undefined) {
  score(resolve(opt.score));
} else {
  const cwd = join(ref, 'reproductions/async-swe-agents');
  const cli = join(cwd, '.venv/bin/asyncodebench');
  const blockers = [];
  if (!existsSync(cli)) blockers.push('Missing native .venv/bin/asyncodebench');
  if (!existsSync(join(ref, 'reproductions/software-agent-sdk'))) blockers.push('Missing pinned OpenHands SDK checkout');
  if (spawnSync('docker', ['version', '--format', '{{.Server.Version}}'], { timeout: 10000 }).status !== 0)
    blockers.push('Docker daemon unavailable');
  if (blockers.length) {
    console.error('BLOCKED:', blockers.join(' | '));
    process.exitCode = 2;
  } else {
    // Upstream builds an LLM client even for custom adapters. Port 9 makes any accidental call fail.
    const env = { PATH: process.env.PATH, HOME: process.env.HOME, BENCH_TASK: opt.task, BENCH_CODEX_DIR, BENCH_CLAUDE_DIR, TMPDIR: '/private/tmp', ASYNCODEBENCH_ROOT: ref,
      PYTHONPATH: import.meta.dirname, PYTHONDONTWRITEBYTECODE: '1', LITELLM_LOCAL_MODEL_COST_MAP: 'True',
      LLM_API_KEY: 'unused', LLM_BASE_URL: 'http://127.0.0.1:9/v1',
      // The SDK omits --platform on local builds, so an arm64 host would tag the x86 image arm64.
      DOCKER_DEFAULT_PLATFORM: 'linux/amd64',
      // docker buildx can hang after it has stored the image. batch.mjs then starts again with that image.
      ASYNCODEBENCH_AGENT_SERVER_BUILD_TIMEOUT: '420' };
    const command = opt.command === undefined ? undefined : JSON.parse(opt.command);
    const agent = command
      ? ['external_adapter:ExternalCommandAdapter', '--agent-config-json', JSON.stringify({ command })]
      : ['examples.agents.diagnostic_adapter:DiagnosticAgentAdapter'];
    const batch = mkdtempSync(join(root, `runs/asyncodebench-${command ? 'external' : 'stub'}-${protocol === 'single' ? 'single-' : ''}${opt.task}-`));
    console.log(batch);
    for (const repeat of command ? [1] : [1, 2]) {
      const dir = join(batch, String(repeat));
      const started = Date.now();
      const native = args => {
        const result = spawnSync(cli, args, { cwd, env, stdio: 'inherit' });
        if (result.error) throw result.error;
        assert.equal(result.status, 0, 'Native ' + args[0] + ' failed');
      };
      native(['run', '--task', task.task_id, '--protocol', protocol, '--agent-import-path', ...agent,
        '--model', 'test/no-model-call', '--output-dir', dir]);
      native(['validate-run', dir]);
      // A run with one failed worker still validates upstream, so check both here.
      const calls = read(join(dir, 'agent_adapter_executions.jsonl')).trim().split('\n').map(JSON.parse);
      assert.equal(new Set(calls.map(c => c.request.agent_id)).size, workers);
      for (const call of calls) assert.equal(call.response.error, null, call.request.agent_id + ': ' + call.response.error);
      console.log({ seconds: (Date.now() - started) / 1000 });
      score(dir);
    }
  }
}

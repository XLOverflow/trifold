import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isolatedArgs } from './agent.mjs';
import { check } from './check.mjs';
import { score, workload } from './score.mjs';

const read = file => readFileSync(file, 'utf8');
const here = import.meta.dirname;
const checker = join(here, 'check.mjs');
const rows = file => read(file).trim().split('\n').map(JSON.parse);

test('checker cannot open the scorer, and treats a plausible wrong value as present', () => {
  const { facts } = workload(301);
  const wrong = JSON.stringify({ ...facts, canary_port: '12345' });
  const flags = ['--permission', '--allow-fs-read=' + checker];
  const env = { env: {}, encoding: 'utf8' };
  const probe = "require('node:fs').readFileSync(process.argv[1])";
  const denied = spawnSync(process.execPath, [...flags, '-e', probe, join(here, 'score.mjs')], env);
  assert.match(denied.stderr, /ERR_ACCESS_DENIED/);
  assert.doesNotMatch(read(checker), /\b(import\s*[(\s]|require|workload|score|process\.env|process\.argv)\b/);
  for (const text of [JSON.stringify(facts), wrong]) {
    assert.deepEqual(JSON.parse(execFileSync(process.execPath, [...flags, checker], { ...env, input: text })), []);
  }
  assert.deepEqual(score(301, wrong), { pass: false, wrongKeys: ['canary_port'] });
  const numeric = JSON.stringify({ ...facts, canary_port: Number(facts.canary_port) });
  assert.equal(score(301, numeric).pass, true);
  assert.deepEqual(check(numeric), ['canary_port']);
  assert.equal(check('invalid').length, 8);
  assert.deepEqual(check(JSON.stringify({ ...facts, canary_port: null })), ['canary_port']);
});

test('restrict tools and host access on every launch strategy', () => {
  for (const command of [[], ['fork'], ['resume']]) {
    const args = isolatedArgs('codex', ['exec', ...command, '-c', 'sandbox_workspace_write.network_access=true',
      '--sandbox', 'workspace-write', '-c', 'model_reasoning_effort="low"', '--json', '-'], false);
    assert.ok(!args.some(a => a.includes('network_access') || a === 'workspace-write'));
    assert.ok(args.includes('--ignore-user-config') && args.includes('mcp_servers={}'));
    assert.ok(args.includes('model_reasoning_effort="low"') && args.some(a => a.includes('network={enabled=false}')));
    for (const feature of ['apps', 'plugins', 'multi_agent', 'multi_agent_v2', 'shell_tool']) {
      assert.equal(args[args.indexOf(feature) - 1], '--disable');
    }
    const claude = isolatedArgs('claude', ['-p', '--permission-mode', 'bypassPermissions', ...command], false);
    assert.ok(claude.includes('--restricted') && claude.includes('--strict-mcp-config'));
    assert.equal(claude[claude.indexOf('--tools') + 1], '');
    assert.ok(!claude.includes('bypassPermissions'));
  }
});

function run(t, ...args) {
  const temp = mkdtempSync(join(tmpdir(), 'handoff-test-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const out = join(temp, 'batch');
  const result = spawnSync(process.execPath, [join(here, 'run.mjs'), '--stub', '--out', out, ...args], {
    encoding: 'utf8', timeout: 60000,
    env: { ...process.env, TRIFOLD_API_URL: 'invalid', TRIFOLD_PORT: 'invalid', TRIFOLD_DATA_DIR: '/dev/null' },
  });
  assert.ifError(result.error);
  return { out, result, calls: rows(join(out, 'calls.jsonl')), summary: JSON.parse(read(join(out, 'summary.json'))) };
}

for (const harness of ['codex', 'claude']) test(harness + ' pairs six arms on four scenarios through the snapshot', t => {
  const { result, out, calls, summary } = run(t, '--harness', harness, '--effort', 'medium');
  assert.equal(result.status, 0, result.stderr);
  const results = rows(join(out, 'results.jsonl'));
  assert.equal(results.length, 24);
  assert.equal(new Set(calls.map(c => c.runId)).size, 32);
  assert.equal(summary.calls, 32);
  assert.equal(summary.usage.inputTokens, 320);
  assert.equal(summary.usage.outputTokens, 64);
  assert.equal(summary.usage.costUsd === null, harness === 'codex');
  for (const c of calls) {
    assert.equal(c.effort, 'medium');
    assert.ok(read(join(out, c.eventsPath)).length);
    assert.ok(read(join(out, c.promptPath)).length);
  }
  for (const trial of [1, 2, 3, 4]) {
    const byArm = Object.fromEntries(results.filter(r => r.trial === trial).map(r => [r.arm, r]));
    const { card, fork, contract, repair, retry, ask } = byArm;
    assert.equal(card.status, 'done');
    assert.equal(card.pass, false);
    assert.equal(fork.pass, true);
    assert.equal(fork.strategy, 'fork_upstream');
    assert.equal(card.runIds[0], fork.runIds[0]);
    assert.equal(contract.pass, trial === 1);
    for (const r of [repair, retry]) {
      assert.deepEqual(r.runIds.slice(0, 2), contract.runIds);
      assert.equal(r.pass, trial < 3);
      assert.equal(r.runIds.length, trial === 1 ? 2 : 3);
    }
    // Only asking the source can recover a value the card never had (trial 4).
    assert.equal(ask.pass, trial !== 3);
    assert.equal(ask.runIds.length, trial === 1 ? 2 : 4);
    if (trial === 1) continue;
    const asked = calls.find(c => c.trial === trial && c.step === 'ask-source');
    assert.equal(asked.sessionId, calls.find(c => c.trial === trial && c.step === 'contract-seed').sessionId);
    assert.ok(!read(join(out, asked.promptPath)).includes(workload(trial).facts.canary_port));
    assert.equal(repair.strategy, 'resume_self');
    assert.equal(repair.sessionId, contract.sessionId);
    assert.notEqual(retry.sessionId, contract.sessionId);
    assert.equal(read(join(out, retry.promptPath)), read(join(out, contract.promptPath)));
    const feedback = read(join(out, repair.promptPath));
    assert.match(feedback, /Missing or malformed: canary_port\./);
    assert.ok(!feedback.includes(workload(trial).facts.canary_port));
  }
  const initial = summary.arms.find(a => a.arm === 'contract');
  assert.equal(initial.passRate, 1 / 4);
  assert.equal(initial.wrongDoneRate, 3 / 4);
  assert.equal(initial.falseBlockRate, 0);
});

test('stop at the first observed token or cost limit, even mid-pair', t => {
  for (const args of [['--max-tokens', '12'], ['--harness', 'claude', '--max-usd', '0.001']]) {
    const { result, calls, summary } = run(t, ...args);
    assert.notEqual(result.status, 0);
    assert.equal(calls.length, 1);
    assert.match(summary.halt, /limit reached/);
    assert.deepEqual(summary.arms, []);
  }
});

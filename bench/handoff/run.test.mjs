import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isolatedArgs } from './agent.mjs';
import { check } from './check.mjs';
import { defects, score, workload } from './score.mjs';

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

test('hard evidence keeps one right answer inside the card, and planted gaps separate the repairs', t => {
  const { result, out, calls } = run(t, '--first', '311', '--trials', '10', '--max-tokens', '9999');
  assert.equal(result.status, 0, result.stderr);
  assert.ok(rows(join(out, 'results.jsonl')).filter(r => r.arm !== 'card').every(r => r.pass));
  for (const c of calls.filter(c => c.step === 'contract')) {
    const line = read(join(out, c.promptPath)).match(/HANDOFF .*canary_port=\d+/)[0];
    assert.ok(line.length > 310 && line.length <= 380, 'handoff length ' + line.length);
  }

  const planted = run(t, '--first', '321', '--trials', '4');
  assert.equal(planted.result.status, 0, planted.result.stderr);
  const results = rows(join(planted.out, 'results.jsonl'));
  for (const trial of [321, 322, 323, 324]) {
    const [defect, key] = defects[trial];
    const pass = Object.fromEntries(results.filter(r => r.trial === trial).map(r => [r.arm, r.pass]));
    // A downstream retry cannot invent what the card lost. Only the source still knows it.
    assert.deepEqual(pass, { contract: false, repair: defect === 'answer', retry: defect === 'answer', ask: true });
    const call = step => planted.calls.find(c => c.trial === trial && c.step === step);
    const prompt = step => read(join(planted.out, call(step).promptPath));
    assert.deepEqual(results.find(r => r.trial === trial && r.arm === 'contract').issues, [key]);
    assert.ok(!prompt('retry').includes('Set ' + key));
    assert.equal(prompt('retry'), prompt('contract'));
    const value = workload(trial).facts[key];
    for (const step of ['contract', 'retry']) assert.equal(prompt(step).includes(value), defect === 'answer');
    for (const step of ['repair', 'ask-source']) assert.ok(!prompt(step).includes(value));
  }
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

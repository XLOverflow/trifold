import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

// Golden values from 13a7b13, before routing or single-session controls.
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
test('all original evidence and answers are unchanged', () => {
  assert.equal(digest(Array.from({ length: 460 }, (_, i) => workload(i + 1))),
    'a540d0b064e94f87b52875e1a699ef95e7e9f30272ab01c458676b54e030ee96');
});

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
  assert.deepEqual(check(numeric), []); // The checker must not reject what the scorer accepts.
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
  const prompts = calls.map(c => [c.trial, c.step, read(join(out, c.promptPath))
    .replace(/Workspace cwd: .*/g, 'WORKSPACE').replace(/\b([gtp])_[a-f0-9]{8}\b/g, '$1_ID')]);
  assert.equal(digest(prompts), '7dd3cc144e525d6a096996d680e0062f07228340187468869ce475e8a8dfdfec');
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
  assert.deepEqual(recompute(planted.out), planted.summary);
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
    if (defect === 'answer') assert.ok(prompt('contract').includes('Set ' + key + ' to null'));
    assert.equal(prompt('retry'), read(join(planted.out, String(trial), '1/contract.txt')));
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

function recompute(out) {
  return JSON.parse(execFileSync(process.execPath, [join(here, 'run.mjs'), '--recompute', out], { encoding: 'utf8', stdio: 'pipe' }));
}

for (const source of ['codex', 'claude']) {
  const target = source === 'codex' ? 'claude' : 'codex';
  test(source + ' to ' + target + ' routes retries and accounts for each vendor once', t => {
    const { out, calls, result, summary } = run(t, '--harness', source, '--model', 'stub-source',
      '--answer-harness', target, '--answer-model', 'stub-target', '--trials', '2');
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /计划调用 8–16 次/);
    const { plannedByHarness } = JSON.parse(read(join(out, 'plan.json')));
    assert.deepEqual(plannedByHarness[source], { minCalls: 4, maxCalls: 6 });
    assert.deepEqual(plannedByHarness[target], { minCalls: 4, maxCalls: 10 });
    assert.match(summary.notApplicable.fork, /不适用/);
    assert.deepEqual(summary.arms.map(a => a.arm), ['card', 'contract', 'repair', 'retry', 'ask']);
    assert.equal(summary.calls, 12);
    assert.equal(summary.byHarness[source].calls, 5);
    assert.equal(summary.byHarness[target].calls, 7);
    assert.equal(summary.usage.costUsd, null);
    assert.equal(summary.byHarness.codex.usage.costUsd, null);
    const claude = summary.byHarness.claude;
    assert.equal(claude.usage.costUsd, claude.calls * 0.001);
    for (const c of calls) {
      const seed = c.step.endsWith('-seed'), upstream = seed || c.step === 'ask-source';
      assert.equal(c.harness, upstream ? source : target);
      assert.equal(c.model, upstream ? 'stub-source' : 'stub-target');
      assert.equal(c.grade === null, upstream);
      const args = JSON.parse(read(join(out, c.argsPath)));
      const raw = rows(join(out, c.rawEventsPath));
      assert.ok(read(join(out, c.promptPath)).length);
      assert.equal(args[args.indexOf(c.harness === 'claude' ? '--model' : '-m') + 1], c.model);
      if (c.harness === 'claude') {
        assert.match(c.harnessVersion, /^stub 2\./);
        assert.equal(raw[0].session_id, c.sessionId);
        assert.equal(args[args.indexOf('--tools') + 1], seed ? 'Read' : '');
        assert.equal(args.includes('Read(./evidence/**)'), seed);
      } else {
        assert.match(c.harnessVersion, /codex-cli/);
        assert.equal(raw[0].thread_id, c.sessionId);
        assert.equal(args.includes('shell_tool'), !seed);
        assert.ok(args.some(a => a.includes('network={enabled=false}')));
      }
    }
    const call = step => calls.find(c => c.trial === 2 && c.step === step);
    assert.equal(call('ask-source').sessionId, call('contract-seed').sessionId);
    assert.equal(call('repair').sessionId, call('contract').sessionId);
    for (const step of ['card', 'contract', 'ask', 'retry']) {
      assert.equal(call(step).strategy, 'fresh');
      assert.match(read(join(out, call(step).promptPath)), /Upstream L0 cards/);
    }
    const ask = rows(join(out, 'results.jsonl')).find(r => r.arm === 'ask' && r.trial === 2);
    assert.equal(ask.byHarness.codex.calls, 2);
    assert.equal(ask.byHarness.claude.usage.inputTokens, 20);
    assert.equal(ask.costUsd, null);
    assert.deepEqual(recompute(out), summary);
  });

  test(source + ' single-session control resumes its own Point without a card', t => {
    const { out, calls, result, summary } = run(t, '--harness', source, '--single', '--single-model', 'stub-single',
      '--first', '321', '--trials', '1', '--repeats', '2');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(summary.calls, 4);
    assert.equal(summary.arms.length, 1);
    assert.equal(summary.arms[0].passAllRate, 1);
    assert.notEqual(calls[0].sessionId, calls[2].sessionId);
    for (const r of rows(join(out, 'results.jsonl'))) {
      const [seed, answer] = calls.filter(c => c.repeat === r.repeat);
      assert.equal(r.arm, 'single');
      assert.equal(r.defect, undefined);
      assert.deepEqual(r.runIds, [seed.runId, answer.runId]);
      assert.equal(seed.pointId, answer.pointId);
      assert.equal(seed.sessionId, answer.sessionId);
      assert.equal(answer.strategy, 'resume_self');
      assert.ok([seed, answer].every(c => c.model === 'stub-single' && c.harness === source));
      const prompt = read(join(out, answer.promptPath));
      assert.doesNotMatch(prompt, /Upstream L0|HANDOFF|Set stuck_lock_id/);
      assert.ok(!prompt.includes(workload(321).facts.stuck_lock_id));
    }
    assert.deepEqual(recompute(out), summary);
    const file = join(out, 'results.jsonl');
    writeFileSync(file, read(file).replace('"pass":true', '"pass":false'));
    assert.throws(() => recompute(out));
  });
}

test('cross-vendor budgets apply independently and halt the whole batch', t => {
  for (const [cap, amount] of [['--max-usd', '0.001'], ['--max-tokens', '24']]) {
    const { calls, summary, result } = run(t, '--answer-harness', 'claude', cap, amount);
    assert.notEqual(result.status, 0);
    assert.equal(calls.length, cap === '--max-usd' ? 2 : 3);
    assert.match(summary.halt, /limit reached/);
  }
});

test('real mode rejects incomplete plans before starting either CLI', () => {
  const base = ['--real', '--answer-harness', 'claude', '--model', 'stub-source'];
  for (const [args, error] of [
    [base, /--max-tokens/],
    [[...base, '--max-tokens', '1'], /--max-usd/],
    [[...base, '--max-tokens', '1', '--max-usd', '1'], /--answer-model/],
    [['--real', '--single', '--max-tokens', '1', '--model', 'default'], /explicit --model/],
  ]) {
    const result = spawnSync(process.execPath, [join(here, 'run.mjs'), ...args], { encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, error);
    assert.equal(result.stdout, '');
  }
});

import { inspect } from './check.mjs';
import { grade,cardValues,compare,origin } from './score.mjs';
import { problem,solve,line,l0,mask,prompt,repair } from './problem.mjs';

test('v2 independent solution, card capacity, rotated targets and ambiguous input',()=>{
  const ids=new Set();
  for (const level of [1,2,3]) for (let n=401;n<=466;n++) {
    const {files}=problem('formal',level,n);
    const {facts,released}=solve(files);
    assert(line(facts).length<=380 && facts.stuck_lock_id!==released);
    assert(!ids.has(facts.bad_deploy_id));ids.add(facts.bad_deploy_id);
    assert.deepEqual(cardValues(line(facts)),facts);
    assert(!prompt('B').includes(facts.bad_deploy_id));
    assert.throws(()=>solve({...files,'hosts.jsonl':files['hosts.jsonl'].repeat(2)}));
  }
  assert(!repair('B',['extra']).includes('HANDOFF'));
  assert(repair('K',['extra']).includes('HANDOFF'));
  assert.equal(l0('  a  b\n c '),'a b c');
  assert.equal(l0('x'.repeat(401)),'x'.repeat(399)+'…');
});

test('v2 duplicate escaped keys, types, semantic false blocks and silent errors',()=>{
  const {facts,released}=solve(problem('formal',3,401).files);
  const good=JSON.stringify(facts);
  assert.equal(grade(good,facts).strict,true);
  assert.equal(inspect('{"\\u0063anary_port":1,'+good.slice(1)).problems.duplicate,1);
  assert.equal(inspect('not json').problems.unparsed,1);
  assert.deepEqual(grade('invalid',facts).wrong,[]);
  const wrong={...facts,stuck_lock_id:released};
  assert(grade(JSON.stringify(wrong),facts).silent);
  const mixed=grade(JSON.stringify({...wrong,canary_port:null,other:1}),facts);
  assert.deepEqual(mixed.wrong,['stuck_lock_id']);
  assert.deepEqual(mixed.problems,{extra:1,null:1});
  assert(!mixed.silent);
  const lag=Number(facts.replica_lag_peak_ms).toLocaleString('en-US')+'ms';
  const loose=grade(JSON.stringify({...facts,replica_lag_peak_ms:lag}),facts);
  assert(loose.loose&&!loose.strict);
  for (const v of [true,[],{},-1,1.1,Number.MAX_SAFE_INTEGER+1]) assert(inspect(JSON.stringify({...facts,canary_port:v})).issues.length);
  assert.deepEqual(inspect(JSON.stringify({...facts,workaround_flag:'ff-invalid'})).issues,['workaround_flag']);
  assert.equal(compare(facts,wrong).verdict,'alarm');
  assert.equal(compare(wrong,wrong).verdict,'same');
  assert.equal(compare(wrong,{}).verdict,'unknown');
  assert.equal(origin(line(wrong),line(wrong),mixed,facts,false).stuck_lock_id.state,'copiedWrong');
  assert.equal(origin(line(facts),line(facts),mixed,facts,false).canary_port.state,'readerMissing');
  assert.equal(origin(line(facts),'',mixed,facts,false).canary_port.state,'truncated');
  assert.equal(mask('no lock'),'no lock');
  assert(!mask(line(facts)+' '+released).includes('lk-'));
});

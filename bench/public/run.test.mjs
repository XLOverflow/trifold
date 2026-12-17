import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { design, summarize } from './run.mjs';
import { clients, execute, propose, schedule, total, usage } from './execute.mjs';
import { commitScore, featurePassed, question, read, temp, workspace } from './suites.mjs';

const library = {repo:'fixture/simpy',image:'fixture',base_commit:'a'.repeat(40),reference_commit:'b'.repeat(40),
  src_dir:'src',test:{test_cmd:'python -m pytest',test_dir:'tests'}};
const pair = {repo:'dottxt_ai_outlines_task',task_id:1655,pair:[6,7],image:'fixture'};
const steps = [{title:'A',prompt:'Do A',task:0,dependsOn:[]},{title:'B',prompt:'Do B',task:0,dependsOn:[]},{title:'C',prompt:'Join',task:0,dependsOn:[0,1]}];
const cases = [library,{...library,repo:'fixture/tinydb'},pair,{...pair,pair:[7,10]}].map(row => ({...row,steps})), stage = '0.4';
const dir = t => { const path = temp(); t.after(() => rmSync(path,{recursive:true,force:true})); return path; };
const archive = () => execFileSync('tar',['-cf','-','LICENSE'],{cwd:join(import.meta.dirname,'../..')});

test('official IDs and pair, one frozen graph, two repeats, no grader data in jobs', () => {
  const plan = design({stage,multiple:3,cases});
  const [,,b] = plan.cases;
  for (const item of plan.cases) {
    const q = question(item.row);
    assert.equal(item.jobs.length,6);
    for (const repeat of [1,2]) {
      const jobs = item.jobs.filter(job => job.repeat === repeat);
      assert.deepEqual(jobs.map(j => j.arm),['claude','coop-claude','trifold-claude']);
      assert.deepEqual(jobs.at(-1).steps[2].dependsOn,[0,1]);
    }
    assert(!JSON.stringify(item.jobs).includes(JSON.stringify(q.tests[0]).slice(1,-1)));
    assert(!JSON.stringify(item.jobs).includes(q.ref ?? 'diff --git'));
  }
  assert.equal(question(library).tests.length,140);
  assert(question(pair).parts.every(part => b.jobs[0].steps[0].prompt.includes(part)));
  assert.throws(() => question({...pair,pair:[6,99]}));
  for (const bad of [{stage,multiple:3,cases:[cases[2],cases[2]]},{stage,cases},
    {stage:'0.4-pilot',cases}]) assert.throws(() => design(bad));
  const screen = design({stage:'0.4-screen',cases:[library]});
  assert.deepEqual(screen.cases[0].jobs.map(j => [j.arm,j.repeat,j.steps.length]),[['claude',1,1]]);
});

test('missing test IDs, zero test runs, partial successes and missing usage never inflate scores', () => {
  const report = {tests:[{nodeid:'a',call:{outcome:'passed'}},{nodeid:'b',call:{outcome:'xfail'}},
    {nodeid:'c',outcome:'passed'},{nodeid:'extra',call:{outcome:'passed'}}]};
  assert.deepEqual(commitScore(['a','b','c','d'],report),{passed:2,total:4,score:0.5});
  assert.equal(commitScore(['a'],[{nodeid:'a',outcome:'passed',when:'call'}]).score,1);
  assert.equal(commitScore(['a'],[]).score,0);
  for (const log of ['0 passed','failed','1 passed, 1 failed','1 error, 4 passed','']) assert(!featurePassed(0,log));
  for (const log of ['1 passed','--- PASS: TestOne','ok  pkg','test result: ok. 2 passed; 0 failed'])
    assert(featurePassed(0,log) && !featurePassed(1,log));
  const u = usage([{inputTokens:10,cachedInputTokens:4,outputTokens:2,cacheWriteTokens:0}]);
  assert.equal(total(u),12);
  assert.equal(u.cacheWriteTokens,0);
  assert.equal(usage([u,{}]).cacheWriteTokens,null);
  const rows = [0.5,1].map(score => ({suite:'Commit0',repeat:1,arm:'mixed',score,usage:u}));
  assert.equal(summarize(rows)[0].mean,0.75);
  assert.equal(summarize(rows.map((r,i) => ({...r,score:i,suite:'CooperBench'})))[0].pairsPassed,1);
});

test('history, modified tests and test-only files are excluded from the submission', t => {
  const work = workspace(dir(t),archive());
  assert(!existsSync(join(work.cwd,'.git')));
  assert.equal(work.patch(),'');
  mkdirSync(join(work.cwd,'tests'));
  mkdirSync(join(work.cwd,'__pycache__'));
  for (const p of ['__pycache__/new.cpython-311.pyc','tests/input.js','x_test.go','test_api.py','new.js']) writeFileSync(join(work.cwd,p),'edit');
  const patch = work.patch();
  assert.match(patch,/new.js/);
  assert.doesNotMatch(patch,/pycache|input.js|x_test.go|test_api.py/);
});

test('the planner, its scheduler and both CLIs run one frozen graph, side by side, under a cap', async t => {
  const configs = clients(true), original = process.env.TRIFOLD_POINT_ID, archived = archive();
  const q = question(pair), base = {archive:archived,q,subject:'main',stage,stub:true,configs};
  const planned = await propose({...base,out:dir(t)});
  assert.deepEqual(planned.map(s => [s.title,s.dependsOn]),[['a',[]],['b',[]],['c',[0,1]]]);
  const [solo,,trifold] = schedule(q,planned,stage);
  // The formal arms are all Claude. Codex goes through the same two paths.
  const as = (job,roles) => ({...job,steps:job.steps.map((s,i) => ({...s,h:roles[i%roles.length]}))});
  for (const job of [solo,as(solo,['codex']),trifold,as(trifold,['codex','claude']),{...trifold,steps:trifold.steps.slice(0,1)}]) {
    const out = dir(t), result = await execute({...base,job,out});
    assert.equal(result.reason,null);
    assert.equal(result.unmeasured,0);
    assert.equal(process.env.TRIFOLD_POINT_ID,original);
    assert.deepEqual(result.calls.map(c => c.h).sort(),job.steps.map(s => s.h).sort());
    assert.match(result.patch,/stub.txt/);
    for (const call of result.calls) {
      assert.deepEqual(call.usage,{inputTokens:10,cachedInputTokens:3,cacheWriteTokens:1,outputTokens:2});
      const prompt = read(join(out,(call.runId ?? 'solo')+'.txt'));
      assert(!prompt.includes('diff --git'));
      if (!job.steps[0].title) { assert.equal(prompt,job.steps[0].prompt); continue; }
      assert.equal(call.runStatus,'done');
      if (call.step === 2) assert.match(prompt,/Wrote a marker/);
    }
    if (job.steps.length > 1) {
      const [a,b] = [0,1].map(i => result.calls.find(c => c.step === i));
      assert(a.startedAt < b.endedAt && b.startedAt < a.endedAt,'independent steps must overlap');
    }
  }
  const [coop] = schedule(q,planned,'0.4-probe'), out = dir(t);
  const result = await execute({...base,stage:'0.4-probe',job:coop,out});
  assert.equal(result.reason,null);
  assert.deepEqual(result.patches.map(p => p.match(/^diff --git a\/(\S+)/)[1]),['stub-agent1.txt','stub-agent2.txt']);
  for (const [i,name] of ['agent1','agent2'].entries()) {
    const prompt = read(join(out,name+'.txt'));
    assert(prompt.includes(q.parts[i]) && !prompt.includes(q.parts[1-i]) && !prompt.includes('/workspace/repo'));
  }
  const limited = await execute({...base,job:trifold,out:dir(t),cap:11});
  assert.equal(limited.reason,'over budget');
  // The product starts the next step at once, so it may have begun. It must not have finished.
  assert(limited.calls.every(c => c.step !== 2 || c.runStatus === 'stopped'));
});

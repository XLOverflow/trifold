import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { design, summarize } from './run.mjs';
import { clients, execute, schedule, total, usage } from './execute.mjs';
import { commitScore, featurePassed, question, read, temp, workspace } from './suites.mjs';

const library = {repo:'fixture/simpy',image:'fixture',base_commit:'a'.repeat(40),reference_commit:'b'.repeat(40),
  src_dir:'src',test:{test_cmd:'python -m pytest',test_dir:'tests'}};
const pair = {repo:'dottxt_ai_outlines_task',task_id:1655,pair:[6,7],image:'fixture'};
const cases = [library,pair], stage = '0.4-pilot';
const dir = t => { const path = temp(); t.after(() => rmSync(path,{recursive:true,force:true})); return path; };
const archive = () => execFileSync('tar',['-cf','-','LICENSE'],{cwd:join(import.meta.dirname,'../..')});

test('official IDs and pair, frozen directions, two repeats, no grader data in jobs', () => {
  const plan = design({stage,cases});
  const [a,b] = plan.cases;
  for (const item of plan.cases) {
    const q = question(item.row);
    assert.equal(item.jobs.length,10);
    for (const repeat of [1,2]) {
      const jobs = item.jobs.filter(job => job.repeat === repeat);
      assert.deepEqual(jobs.map(j => j.arm),['codex','claude','trifold-codex','trifold-claude','mixed']);
      assert.deepEqual(jobs.at(-1).steps.map(s => s.h),item === a ? ['codex','claude'] : ['claude','codex']);
      assert.deepEqual(jobs.at(-1).steps[1].dependsOn,[0]);
    }
    assert(!JSON.stringify(item.jobs).includes(JSON.stringify(q.tests[0]).slice(1,-1)));
    assert(!JSON.stringify(item.jobs).includes(q.ref ?? 'diff --git'));
  }
  assert.equal(question(library).tests.length,140);
  assert(question(pair).parts.every(part => b.jobs[0].steps[0].prompt.includes(part)));
  assert.throws(() => question({...pair,pair:[6,99]}));
  assert.throws(() => design({stage,cases:[pair,pair]}));
  assert.throws(() => design({stage:'0.4',multiple:2,cases}));
  assert.throws(() => design({stage:'0.4',cases}));
  const formal = design({stage:'0.4',multiple:2,cases:[...cases,
    {...library,repo:'fixture/tinydb'},{...pair,pair:[7,10]}]});
  for (const group of Map.groupBy(formal.cases,c => c.suite).values())
    assert.deepEqual(group.map(c => c.jobs.at(-1).steps[0].h),['codex','claude']);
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
  for (const p of ['tests/input.js','x_test.go','test_api.py','new.js']) writeFileSync(join(work.cwd,p),'edit');
  const patch = work.patch();
  assert.match(patch,/new.js/);
  assert.doesNotMatch(patch,/input.js|x_test.go|test_api.py/);
});

test('direct CLIs and isolated main snapshot run both suites, including mixed handoff and cap', async t => {
  const configs = clients(true), original = process.env.TRIFOLD_POINT_ID;
  const base = archive();
  for (const [i,row] of cases.entries()) {
    const q = question(row);
    const jobs = schedule(q,i === 1);
    for (const job of jobs.slice(0,5)) {
      const out = dir(t);
      const result = await execute({job,archive:base,q,out,subject:'main',stage,stub:true,configs});
      assert.equal(result.reason,null);
      assert.equal(result.calls.length,job.steps.length);
      assert.equal(process.env.TRIFOLD_POINT_ID,original);
      for (const [j,call] of result.calls.entries()) {
        assert.deepEqual(call.usage,{inputTokens:10,cachedInputTokens:3,cacheWriteTokens:1,outputTokens:2});
        assert.equal(call.h,job.steps[j].h);
        const prompt = read(join(out,j+'.txt'));
        assert(!prompt.includes(library.reference_commit) && !prompt.includes('diff --git'));
        if (job.arm === 'mixed' && j) assert.match(prompt,/Wrote a marker/);
        if (job.steps.length === 1) assert.equal(prompt,job.steps[0].prompt);
        else assert.equal(call.runStatus,'done');
      }
      if (i) assert.match(result.patch,/stub.txt/);
    }
    const limited = await execute({job:jobs.at(-1),archive:base,q,out:dir(t),subject:'main',stage,stub:true,configs,cap:11});
    assert.equal(limited.reason,'over budget');
    assert.equal(limited.calls.length,1);
  }
});

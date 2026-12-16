import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { requireRun } from '../plan/check.mjs';
import { digest, grade, prepare, question, read, root, save } from './suites.mjs';
import { clients, execute, schedule, total, usage } from './execute.mjs';

const json = path => JSON.parse(read(path));
const write = (path,value) => save(path,JSON.stringify(value,null,2)+'\n');
const subdir = (parent,name) => { const path = join(parent,name); mkdirSync(path); return path; };

export function design({stage,cases,multiple = null}) {
  const pilot = stage === '0.4-pilot';
  assert(pilot || stage === '0.4');
  assert(pilot ? multiple === null : Number.isFinite(multiple) && multiple > 0,'Check gate B token multiple');
  const questions = cases.map(question);
  assert(questions.length && new Set(questions.map(q => q.id)).size === questions.length,'Missing or duplicate questions');
  const groups = Map.groupBy(questions,q => q.suite);
  for (const group of groups.values()) assert(pilot ? group.length === 1 : group.length%2 === 0,
    'One pilot per suite or even formal counts required');
  return {stage,multiple,cases:questions.map((q,i) => ({
    row:cases[i],id:q.id,suite:q.suite,
    jobs:schedule(q,pilot ? q.suite === 'CooperBench' : groups.get(q.suite).indexOf(q)%2 === 1)
  }))};
}

function freeze(dir,plan) {
  for (const item of plan.cases) {
    const {q,gold,fingerprint} = prepare(item.row);
    const out = subdir(dir,item.id);
    const checks = gold.map((patch,i) => grade(q,patch,subdir(out,'gold'+i)));
    const reference = q.suite === 'Commit0' ? checks[0] :
      {features:checks.map((c,i) => c.features[i]),score:Number(checks.every((c,i) => c.features[i].passed))};
    const blank = grade(q,'',subdir(out,'blank'));
    Object.assign(item,{fingerprint,reference,blank});
    item.row.image = q.image;
    write(join(out,'calibration.json'),{reference,blank});
    assert.equal(reference.score,1,item.id+' reference must pass');
    assert.equal(blank.score,0,item.id+' blank must fail');
  }
  write(join(dir,'plan.json'),plan);
  save(join(dir,'plan.sha256'),digest(read(join(dir,'plan.json'))));
}

function load(dir) {
  const raw = read(join(dir,'plan.json'));
  assert.equal(digest(raw),read(join(dir,'plan.sha256')),'Frozen plan changed');
  const plan = JSON.parse(raw);
  const expected = design({...plan,cases:plan.cases.map(c => c.row)});
  for (const [i,item] of plan.cases.entries()) {
    assert.deepEqual(item.jobs,expected.cases[i].jobs);
    assert.equal(item.id,expected.cases[i].id);
    assert.equal(item.suite,expected.cases[i].suite);
    assert.equal(item.reference.score,1);
    assert.equal(item.blank.score,0);
  }
  return plan;
}

export function summarize(rows) {
  const groups = Map.groupBy(rows,r => [r.suite,r.arm,r.repeat].join('/'));
  return Array.from(groups,([group,batch]) => {
    const passed = batch.reduce((n,row) => n+row.score,0);
    return {group,count:batch.length,...(batch[0].suite === 'Commit0' ? {mean:passed/batch.length} : {pairsPassed:passed}),
      incomplete:batch.filter(r => r.reason).length,usage:usage(batch.map(r => r.usage))};
  });
}

async function run(dir,subject,stub) {
  assert(['main','after'].includes(subject));
  const plan = load(dir);
  const {stage,multiple} = plan;
  if (!stub) requireRun(stage,subject);
  const configs = clients(stub);
  const commit = read(join(root,'subjects',subject+'.commit')).trim();
  assert.match(commit,/^[a-f0-9]{7,40}$/);
  const mode = stub ? 'stub-' : 'real-';
  const sha = read(join(dir,'plan.sha256'));
  let baseline = [];
  if (subject === 'after') {
    const main = join(dir,mode+'main');
    const summary = json(join(main,'summary.json'));
    const raw = read(join(main,'results.jsonl'));
    assert.equal(summary.resultsSha256,digest(raw),'Baseline changed');
    baseline = raw.trim().split('\n').map(JSON.parse);
    assert.equal(baseline.length,plan.cases.length*10);
    for (const r of baseline) {
      assert(r.sha === sha && r.stub === stub && r.subject === 'main');
      for (const call of r.calls) {
        assert.equal(call.model,configs[call.h].model,'Model changed since baseline');
        assert.equal(call.version,configs[call.h].version,'CLI changed since baseline');
      }
    }
  }
  const output = subdir(dir,mode+subject);
  const rows = [];
  let failures = 0;
  for (const {id,suite,row,fingerprint,jobs} of plan.cases) {
    const {q,archive,fingerprint:current} = prepare(row);
    assert.equal(current,fingerprint,'Question inputs changed: '+id);
    for (const job of jobs) {
      const {arm,repeat} = job, solo = job.steps.length === 1;
      if (subject === 'after' && solo) continue;
      const refs = {};
      if (!solo) for (const h of new Set(job.steps.map(s => s.h))) {
        const r = (subject === 'after' ? baseline : rows).find(r => r.id === id && r.arm === h && r.repeat === repeat);
        assert(r && r.sha === sha && !r.reason && total(r.usage)>0,'Missing matched solo usage');
        refs[h] = total(r.usage);
      }
      const cap = solo || !multiple ? null : Math.floor(multiple*Math.min(...Object.values(refs)));
      const out = subdir(output,[id,arm,repeat].join('.'));
      const {patch,...result} = await execute({job,archive,q,out,subject,stage,stub,configs,cap});
      const tokens = total(result.usage);
      const ratios = Object.fromEntries(Object.entries(refs).map(([h,n]) => [h,tokens == null ? null : tokens/n]));
      const record = {sha,stub,subject,commit,id,suite,arm,repeat,cap,ratios,...result};
      write(join(out,'execution.json'),record);
      const tests = grade(q,patch,out);
      const score = result.reason || !patch ? 0 : tests.score;
      const rowResult = {...record,tests,score};
      rows.push(rowResult);
      appendFileSync(join(output,'results.jsonl'),JSON.stringify(rowResult)+'\n');
      console.log(id,arm,repeat,score,result.reason ?? '',tokens);
      failures = result.reason && result.reason !== 'over budget' ? failures+1 : 0;
      assert(failures < 3 && !(solo && result.reason),'Inspect failed calls before continuing');
    }
  }
  const countersComplete = rows.every(r => Object.values(r.usage).every(n => n !== null));
  write(join(output,'summary.json'),{sha,stub,subject,commit,countersComplete,
    resultsSha256:digest(read(join(output,'results.jsonl'))),groups:summarize(rows)});
  if (!countersComplete) console.warn('Incomplete token counters. Do not mark the pilot passed.');
}

if (import.meta.main) {
  const [action,name,param,mode,...extra] = process.argv.slice(2);
  assert(/^[a-zA-Z0-9][\w-]*$/.test(name ?? '') && !extra.length,'Missing or invalid batch name');
  const real = mode === '--real';
  if (real) assert(!process.env.TRIFOLD_POINT_ID && !process.env.TRIFOLD_RUN_ID,'Operator only');
  for (const k of Object.keys(process.env)) if (k.startsWith('TRIFOLD_')) delete process.env[k];
  const parent = join(root,'runs/public');
  if (action === 'freeze' && param && !mode) {
    const plan = design(json(param));
    mkdirSync(parent,{recursive:true});
    freeze(subdir(parent,name),plan);
  } else if (action === 'run' && (real || mode === '--stub')) {
    await run(join(parent,name),param,!real);
  } else throw Error('freeze BATCH selection.json | run BATCH main|after --stub|--real');
}

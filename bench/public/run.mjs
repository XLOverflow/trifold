import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, openSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { requireRun } from '../plan/check.mjs';
import { digest, grade, merge, packages, prepare, question, read, rehearse, root, save } from './suites.mjs';
import { clients, execute, propose, schedule, total, usage } from './execute.mjs';

const json = path => JSON.parse(read(path));
const write = (path,value) => save(path,JSON.stringify(value,null,2)+'\n');
const subdir = (parent,name) => { const path = join(parent,name); mkdirSync(path); return path; };

export function design({stage,cases,multiple = null}) {
  const formal = stage === '0.4';
  assert(formal || ['0.4-screen','0.4-probe'].includes(stage));
  assert(formal ? Number.isFinite(multiple) && multiple > 0 : multiple === null,'Check gate B token multiple');
  const questions = cases.map(question);
  assert(questions.length && new Set(questions.map(q => q.id)).size === questions.length,'Missing or duplicate questions');
  const groups = Map.groupBy(questions,q => q.suite);
  if (formal) for (const group of groups.values()) assert(group.length%2 === 0,'Even formal counts required');
  return {stage,multiple,cases:questions.map((q,i) => ({
    row:cases[i],id:q.id,suite:q.suite,
    jobs:schedule(q,groups.get(q.suite).indexOf(q)%2 === 1,cases[i].steps,stage)
  }))};
}

// Every question is checked in its own process, all at once. A screening candidate that fails is dropped with its reason.
async function freeze(dir,selection) {
  const path = join(dir,'selection.json');
  write(path,selection);
  const found = await Promise.all(selection.cases.map(async (_,i) => {
    const log = openSync(join(dir,i+'.log'),'wx');
    const [code] = await once(spawn(process.execPath,[import.meta.filename,'freeze-one',basename(dir),'-','--stub',String(i)],
      {stdio:['ignore',log,log]}),'close');
    console.log(i,question(selection.cases[i]).id,code === 0 ? 'ok' : 'failed');
    return code === 0 ? json(join(dir,i+'.json')) : null;
  }));
  const excluded = selection.cases.filter((_,i) => !found[i]).map(row => question(row).id);
  assert(!excluded.length || selection.stage === '0.4-screen','Failed calibration: '+excluded);
  const kept = found.filter(Boolean);
  const plan = design({...selection,cases:kept.map(k => k.row)});
  plan.cases.forEach((item,i) => Object.assign(item,kept[i]));
  write(join(dir,'plan.json'),{...plan,excluded});
  save(join(dir,'plan.sha256'),digest(read(join(dir,'plan.json'))));
}
function freezeOne(dir,i) {
  const row = json(join(dir,'selection.json')).cases[i];
  const {q,gold,archive,fingerprint} = prepare(row);
  const out = subdir(dir,q.id);
  const checks = gold.map((patch,k) => grade(q,patch,subdir(out,'gold'+k)));
  const reference = q.suite === 'Commit0' ? checks[0] :
    {features:checks.map((c,k) => c.features[k]),score:Number(checks.every((c,k) => c.features[k].passed))};
  const blank = grade(q,'',subdir(out,'blank'));
  const spec = packages(q), local = rehearse(q,archive,gold,spec);
  write(join(out,'calibration.json'),{reference,blank,spec,local});
  assert.equal(reference.score,1,'reference must pass');
  assert.equal(blank.score,0,'blank must fail');
  for (const {passed,failed} of local) assert(passed > 0 && passed/(passed+failed) >= 0.9,'reference must pass on this machine');
  write(join(dir,i+'.json'),{row:{...row,image:q.image},fingerprint,reference,blank,spec,local});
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

// One job in its own process: execute() owns the whole environment, so jobs cannot share a process.
async function job(dir,subject,stub,index) {
  const {plan,jobs,sha} = outline(dir,subject);
  const {item,job} = jobs[index], {id,suite,row} = item;
  if (!stub) requireRun(plan.stage,subject);
  const out = join(dir,(stub ? 'stub-' : 'real-')+subject,name(item,job));
  const {refs,cap} = json(join(out,'input.json'));
  const {q,archive,fingerprint} = prepare(row);
  assert.equal(fingerprint,item.fingerprint,'Question inputs changed: '+id);
  const commit = read(join(root,'subjects',subject+'.commit')).trim();
  const {patch:tree,patches,...result} = await execute({job,archive,q,spec:item.spec,out,subject,stage:plan.stage,stub,configs:clients(stub),cap});
  const tokens = total(result.usage);
  const ratios = Object.fromEntries(Object.entries(refs).map(([h,n]) => [h,tokens == null || n == null ? null : tokens/n]));
  const record = {sha,stub,subject,commit,id,suite,arm:job.arm,repeat:job.repeat,cap,ratios,...result};
  write(join(out,'execution.json'),record);
  const merged = patches && merge(q,patches,out), patch = merged ? merged.patch : tree;
  const tests = {...grade(q,patch,out),...(merged && {merge:merged.status})};
  write(join(out,'row.json'),{...record,tests,score:result.reason || !patch ? 0 : tests.score});
}

const name = (item,job) => [item.id,job.arm,job.repeat].join('.');
function outline(dir,subject) {
  const plan = load(dir);
  const jobs = plan.cases.flatMap(item => item.jobs.map(job => ({item,job,solo:job.steps.length === 1})))
    .filter(j => subject === 'main' || !j.solo);
  return {plan,jobs,sha:read(join(dir,'plan.sha256'))};
}

// Before the formal freeze: the version before the fixes plans every chosen question once.
async function plans(input,output,stub) {
  const selection = json(input), configs = clients(stub);
  assert(['0.4','0.4-probe'].includes(selection.stage));
  const folder = output+'.trace';
  mkdirSync(folder);
  await Promise.all(selection.cases.map(async (_,i) => {
    const log = openSync(join(folder,i+'.log'),'wx');
    const [code] = await once(spawn(process.execPath,[import.meta.filename,'propose-one',input,join(folder,String(i)),stub ? '--stub' : '--real',String(i)],
      {stdio:['ignore',log,log]}),'close');
    assert.equal(code,0,'Planning failed: '+i);
  }));
  for (const [i,row] of selection.cases.entries()) row.steps = json(join(folder,String(i),'steps.json'));
  write(output,{...selection,planner:configs.codex.version});
}
async function planOne(input,out,stub,i) {
  mkdirSync(out);
  const {cases:{[i]:row},stage} = json(input);
  const {q,archive} = prepare(row);
  write(join(out,'steps.json'),await propose({q,archive,out,subject:'main',stage,stub,configs:clients(stub)}));
}

async function run(dir,subject,stub,lanes) {
  assert(['main','after'].includes(subject));
  const plan = load(dir);
  const {stage,multiple} = plan;
  if (!stub) requireRun(stage,subject);
  assert(Number.isInteger(lanes) && lanes >= 1 && lanes <= 24,'--lanes 1 to 24');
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
  const output = join(dir,mode+subject);
  mkdirSync(output,{recursive:true});
  const {jobs} = outline(dir,subject);
  const path = j => join(output,name(j.item,j.job)), done = j => existsSync(join(path(j),'row.json'));
  const row = j => json(join(path(j),'row.json'));
  let failures = 0;
  // Everything independent runs at once. A token cap needs the matching solo runs first, so only then are there two waves.
  async function wave(list) {
    const queue = list.filter(j => !done(j));
    await Promise.all(Array.from({length:lanes},async () => {
      while (queue.length && failures < 3) {
        const j = queue.shift(), {item,job:{arm,repeat,steps}} = j, out = path(j);
        const refs = {};
        if (!j.solo) for (const h of new Set(steps.map(s => s.h))) {
          const solo = jobs.find(k => k.item === item && k.job.arm === h && k.job.repeat === repeat);
          if (stage === '0.4-probe') break;
          const r = subject === 'after' ? baseline.find(r => r.id === item.id && r.arm === h && r.repeat === repeat)
            : done(solo) ? row(solo) : null;
          refs[h] = r && !r.reason ? total(r.usage) : null;
        }
        if (multiple && !j.solo) assert(Object.values(refs).every(n => n > 0),'Missing matched solo usage: '+item.id);
        mkdirSync(out);
        write(join(out,'input.json'),{refs,// Gate B: a mixed run is measured against the vendor that uses more.
          cap:multiple && !j.solo ? Math.floor(multiple*Math.max(...Object.values(refs))) : null});
        const log = openSync(join(out,'job.log'),'wx');
        const child = spawn(process.execPath,[import.meta.filename,'job',basename(dir),subject,stub ? '--stub' : '--real',String(jobs.indexOf(j))],
          {stdio:['ignore',log,log]});
        const [code] = await once(child,'close');
        const r = done(j) ? row(j) : null;
        console.log(item.id,arm,repeat,r ? r.score : 'no result',r ? r.reason ?? '' : 'exit '+code,r && total(r.usage));
        if (!r || (r.reason && r.reason !== 'over budget')) failures++;
      }
    }));
  }
  if (multiple) for (const solo of [true,false]) await wave(jobs.filter(j => j.solo === solo));
  else await wave(jobs);
  assert(jobs.every(done),'Inspect jobs without row.json, move their folders aside, then run the same command again');
  const rows = jobs.map(j => {
    const r = row(j);
    // Without a cap, ratios are filled in once every solo run is known.
    if (!j.solo && subject === 'main') for (const h of Object.keys(r.ratios)) {
      const solo = total(row(jobs.find(k => k.item === j.item && k.job.arm === h && k.job.repeat === r.repeat)).usage);
      r.ratios[h] = solo && total(r.usage) ? total(r.usage)/solo : null;
    }
    return r;
  });
  save(join(output,'results.jsonl'),rows.map(r => JSON.stringify(r)+'\n').join(''));
  const countersComplete = rows.every(r => Object.values(r.usage).every(n => n !== null));
  write(join(output,'summary.json'),{sha,stub,subject,commit,countersComplete,
    resultsSha256:digest(read(join(output,'results.jsonl'))),groups:summarize(rows)});
  if (!countersComplete) console.warn('Incomplete token counters. Do not mark the pilot passed.');
}

if (import.meta.main) {
  const [action,batch,param,mode,extra,...rest] = process.argv.slice(2);
  if (!action?.startsWith('propose')) assert(/^[a-zA-Z0-9][\w-]*$/.test(batch ?? '') && !rest.length && (extra === undefined || /^\d+$/.test(extra)),'Missing or invalid batch name');
  const real = mode === '--real';
  if (real) assert(!process.env.TRIFOLD_POINT_ID && !process.env.TRIFOLD_RUN_ID,'Operator only');
  for (const k of Object.keys(process.env)) if (k.startsWith('TRIFOLD_')) delete process.env[k];
  const parent = join(root,'runs/public');
  if (action === 'freeze' && param && !mode) {
    const selection = json(param);
    design(selection);
    mkdirSync(parent,{recursive:true});
    await freeze(subdir(parent,batch),selection);
  } else if (action === 'freeze-one' && extra) {
    freezeOne(join(parent,batch),Number(extra));
  } else if (action === 'run' && (real || mode === '--stub')) {
    await run(join(parent,batch),param,!real,Number(extra ?? 12));
  } else if (action === 'propose' && (real || mode === '--stub')) {
    await plans(resolve(batch),resolve(param),!real);
  } else if (action === 'propose-one' && extra) {
    await planOne(batch,param,!real,Number(extra));
  } else if (action === 'job' && extra) {
    await job(join(parent,batch),param,!real,Number(extra));
  } else throw Error('propose selection.json out.json --stub|--real | freeze BATCH selection.json | run BATCH main|after --stub|--real [jobs at once, default 12]');
}

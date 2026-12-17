import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { open, close } from '../lane.mjs';
import { hash } from '../handoff/problem.mjs';
import { requireRun } from '../plan/check.mjs';
import { diagnostics } from '../plan.mjs';
import { hashes, load } from '../replay.mjs';
import { clients, usage } from '../public/execute.mjs';
import { read, save, root } from '../public/suites.mjs';
import { questions, jobs, layout, reference, score, tierFor } from './design.mjs';

const here=import.meta.dirname;
const write=(file,data)=>save(file,JSON.stringify(data)+'\n');
const harness=tier=>tier==='claude'?'claude':'codex';
const byJob=job=>questions.find(q=>q.id===job.id);
const runs=graph=>Object.values(graph.runsByPoint).flat();
export function fingerprint() {
  const files=['design.mjs','run.mjs','agent.mjs','stub.mjs','../handoff/problem.mjs','../handoff/check.mjs',
    '../handoff/score.mjs','../handoff/agent.mjs','../plan.mjs','../lane.mjs','../public/execute.mjs'];
  return hash(JSON.stringify([questions,questions.map(reference),jobs,files.map(f=>hash(readFileSync(join(here,f))))]));
}

function settings(subject,stub,freeze) {
  accessSync(join(here,'agent.mjs'),constants.X_OK);
  if (!stub) {
    assert(!process.env.TRIFOLD_POINT_ID && !process.env.TRIFOLD_RUN_ID,'Operator only');
    requireRun('2.1',subject);
  }
  const cli=clients(stub);
  const models={strong:cli.codex.model,weak:'default',claude:cli.claude.model};
  if (!stub) {
    const checks=load(join(root,'runs/preflight.json'));
    models.weak=checks.weak.model;
    assert.equal(new Set(Object.values(models)).size,3);
    for (const [tier,model] of Object.entries(models)) {
      const p=checks[tier], c=cli[harness(tier)];
      assert(model && model!=='default' && model===p.model && p.version===c.version && p.high && p.toolsOff &&
        p.isolated && p.sentinel==='denied' && p.control==='readable' && hash(readFileSync(p.trace))===p.traceSha256);
      assert.equal(realpathSync(load(p.trace).config),c.dir);
    }
  }
  const src=join(root,'subjects',subject);
  const snapshot=hash(JSON.stringify(['server','shared','bin'].map(d=>hashes(join(src,d)))));
  const versions={codex:cli.codex.version??'stub',claude:cli.claude.version??'stub'};
  return {cli,config:{subject,stub,freeze,models,versions,snapshot,plan:hash(read(join(here,'../PLAN.md')))}};
}

async function measure(job,out,{config,cli}) {
  const {subject,stub,models}=config, q=byJob(job);
  const home=realpathSync(mkdtempSync(join(tmpdir(),'stage21-'))), cwd=join(home,'work');
  const env={...process.env}, listeners=['exit','SIGINT','SIGTERM'].map(k=>[k,process.listeners(k)]);
  let app;
  try {
    mkdirSync(cwd);
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env,{HOME:home,PATH:join(here,'../no-keychain')+':'+env.PATH,
      CODEX_HOME:cli.codex.dir??home,CLAUDE_CONFIG_DIR:cli.claude.dir??home,TRIFOLD_DATA_DIR:join(home,'data'),
      OUT:out,SUBJECT:subject,MODE:stub?'stub':'real'});
    const defaults={codex:models[job.arm==='weak'?'weak':'strong'],claude:models.claude};
    for (const h of ['codex','claude']) {
      const bin=join(home,h);
      symlinkSync(join(here,'agent.mjs'),bin);
      process.env['TRIFOLD_'+h.toUpperCase()+'_BIN']=bin;
      process.env[h.toUpperCase()+'_BIN']=cli[h].bin??'';
      process.env[h.toUpperCase()+'_MODEL']=defaults[h];
      if (!stub) assert.equal(execFileSync(bin,['--version'],{cwd,encoding:'utf8',timeout:30000}).trim(),cli[h].version);
    }
    const {applyGraphPatch}=await import(`../../subjects/${subject}/server/src/core/graph.ts`);
    const {parseCodexStreamLine,parseClaudeStreamLine}=await import(`../../subjects/${subject}/server/src/harnesses/parsers.ts`);
    app=await open(subject);
    const {store,runner}=app;
    store.updateSettings({defaultEffort:'high',defaultModels:defaults,
      permissionMode:stub && process.platform!=='darwin'?'full-access':'workspace-write'});
    const goalId=store.createGoal({title:'Analysis',description:q.goal,cwd,maxAutoSpawns:0}).id;
    const graph=()=>store.getGoalGraphSnapshot(goalId,runner.getLiveRunIds());
    const planner=harness(job.planner);
    let plan,error;
    try {
      plan=await runner.planGraph({goalId,harness:planner,instruction:'Plan this Goal.'});
      applyGraphPatch(store,goalId,plan.ops);
    } catch (e) { error=e.message; }
    const initial=graph(), {roots,readers}=layout(q,initial);
    if (!error) {
      // Only the executor configuration is assigned here. Keep every planned prompt and edge.
      for (const p of initial.points) {
        const tier=tierFor(job,roots.includes(p.id));
        store.updatePoint(p.id,{harness:harness(tier),model:models[tier]});
      }
      if (q.files) {
        mkdirSync(join(cwd,'evidence'));
        for (const [name,data] of Object.entries(q.files)) save(join(cwd,'evidence',name),data);
        for (const id of roots) save(join(home,id),'files');
      } else for (const [side,id] of Object.entries(readers)) write(join(home,id),{side,rows:q.packets[side]});
      const deadline=Date.now()+(stub?30_000:1_800_000);
      while (true) {
        const wave=await runner.runReadyPoints({goalId});
        if (!wave.startedRuns.length) break;
        while (runner.getLiveRunIds().length && Date.now()<deadline) await sleep(stub?10:250);
        if (runner.getLiveRunIds().length) {
          error='timeout';
          await runner.shutdown();
          break;
        }
        if (store.listPoints(goalId).some(p=>['failed','needs_human','stale'].includes(p.status))) break;
      }
    }
    const result={graph:graph(),plan,error,prompts:{}};
    const workers=runs(result.graph);
    const parse=planner==='claude'?parseClaudeStreamLine:parseCodexStreamLine;
    const plannerLog=join(out,'planner.jsonl');
    const counts=existsSync(plannerLog)?read(plannerLog).trim().split('\n').map(s=>parse(s).usage).filter(Boolean):[];
    result.plannerUsage=usage(planner==='claude'?counts:counts.slice(-1));
    for (const r of workers) {
      const file=join(out,r.id+'.txt');
      if (existsSync(file)) {
        const prompt=read(file);
        const side=Object.keys(readers).find(k=>readers[k]===r.pointId);
        const expected=side?'\nPrivate feed: '+JSON.stringify({side,rows:q.packets[side]}):'';
        assert.equal(prompt.trimEnd(),r.compiledPrompt.trimEnd()+expected);
        result.prompts[r.id]=prompt;
      } else assert.notEqual(r.status,'done','Missing actual input');
      if (existsSync(r.eventsPath)) save(join(out,r.id+'.events.jsonl'),read(r.eventsPath));
    }
    result.fault=diagnostics([error,...workers.map(r=>r.error)].join('\n'))[0]??null;
    return result;
  } finally {
    try { if (app) await close(app); }
    finally {
      for (const [k,old] of listeners) for (const fn of process.listeners(k)) if (!old.includes(fn)) process.off(k,fn);
      for (const key of Object.keys(process.env)) delete process.env[key];
      Object.assign(process.env,env);
      rmSync(home,{recursive:true,force:true});
    }
  }
}

function replay(dir,job,config) {
  const path=join(dir,job.key);
  const seal=load(path+'.json');
  assert.deepEqual(seal.config,config);
  assert.deepEqual(seal.job,job);
  assert.deepEqual(hashes(path),seal.hashes,'Changed evidence: '+job.key);
  const record=load(join(path,'record.json'));
  const workers=runs(record.graph);
  const result=score(byJob(job),record);
  const counters=[record.plannerUsage,...workers.map(r=>r.usage)];
  return {...job,...result,error:record.error??workers.find(r=>r.error)?.error??null,fault:record.fault,
    calls:counters.length,usage:usage(counters)};
}

export function compare(pairs) {
  const valid=pairs.filter(pair=>pair.every(r=>r.fault!=='moderation'));
  const counts=[0,1].map(i=>{
    const rows=pairs.map(p=>p[i]);
    return {pass:valid.filter(p=>p[i].pass).length,blocked:rows.filter(r=>r.blocked.length).length,
      missing:rows.filter(r=>r.missing.length).length,cut:rows.filter(r=>r.cut.length).length,
      unchecked:rows.filter(r=>r.unchecked.length).length,splitNew:rows.filter(r=>r.split && byJob(r).packets).length,
      routedNew:rows.filter(r=>r.routed).length,
      calls:pairs.reduce((n,p)=>n+p[i].calls,0),usage:usage(pairs.map(p=>p[i].usage))};
  });
  const [before,after]=counts;
  const better=valid.filter(([a,b])=>!a.pass&&b.pass).length, worse=valid.filter(([a,b])=>a.pass&&!b.pass).length;
  const invalid=pairs.some(p=>p.some(r=>r.fault!=='moderation' && (r.fault||r.error)));
  const verdict=invalid || !valid.length || after.unchecked?'证据不足':
    after.missing || after.cut?'仍有放行':better>worse?'修复生效':
    after.blocked>before.blocked?'只会拦，没有变好':'没有证明变好';
  return {before,after,paired:valid.length,moderated:pairs.length-valid.length,better,worse,verdict};
}

if (import.meta.main) {
  const freeze=fingerprint();
  assert.equal(freeze,read(join(here,'freeze.sha256')).trim(),'Question bank or scoring changed');
  const str={type:'string'},flag={type:'boolean'};
  const {positionals:[action,...args],values:o}=parseArgs({allowPositionals:true,options:{
    subject:str,out:str,job:str,all:flag,stub:flag,real:flag}});
  if (action==='list') {
    console.log(JSON.stringify({freeze,goals:questions.map(({id,goal})=>({id,goal})),jobs},null,2));
  } else if (action==='run') {
    assert(!args.length && !!o.stub!==!!o.real && !!o.job!==!!o.all && o.out && ['main','after'].includes(o.subject),
      'run (--stub|--real) --subject main|after --out DIR (--job KEY|--all)');
    const selected=o.all?jobs:jobs.filter(j=>j.key===o.job);
    assert(selected.length,'Unknown job');
    const ctx=settings(o.subject,!!o.stub,freeze);
    const dir=resolve(o.out);
    if (o.real) assert(dir.startsWith(join(root,'runs')+'/'),'Use a batch under runs/');
    mkdirSync(dir,{recursive:true,mode:0o700});
    let last,consecutive=0;
    for (const job of selected) {
      const path=join(dir,job.key);
      if (!existsSync(path+'.json')) {
        mkdirSync(path);
        const record=await measure(job,path,ctx);
        write(join(path,'record.json'),record);
        write(path+'.json',{job,config:ctx.config,hashes:hashes(path)});
      }
      const row=replay(dir,job,ctx.config);
      console.log(JSON.stringify(row));
      const kind=row.fault??(row.error?'execution':null);
      consecutive=kind && kind===last?consecutive+1:1;
      last=kind;
      if (['quota','rate','auth'].includes(kind) || consecutive>=3) throw Error('Paused: '+kind);
    }
  } else {
    assert(action==='compare' && args.length===2,'compare MAIN_DIR AFTER_DIR');
    const configs=args.map(dir=>load(join(dir,jobs[0].key+'.json')).config);
    assert.deepEqual(configs.map(c=>c.subject),['main','after']);
    for (const k of ['stub','freeze','models','versions','plan']) assert.deepEqual(configs[0][k],configs[1][k]);
    assert.equal(configs[0].freeze,freeze);
    const pairs=jobs.map(job=>args.map((dir,i)=>replay(dir,job,configs[i])));
    const summary=compare(pairs);
    if (configs[0].stub) summary.verdict='假 agent 彩排';
    console.log(JSON.stringify({configs,summary,pairs},null,2));
  }
}

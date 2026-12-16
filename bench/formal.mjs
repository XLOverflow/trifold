import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir,tmpdir } from 'node:os';
import { dirname,join,resolve,sep } from 'node:path';
import { parseArgs } from 'node:util';
import { batchBudget,callCount,freeze,providers,enough,account,gate } from './plan.mjs';
import { requireRun } from './plan/check.mjs';
import { hash } from './handoff/problem.mjs';
import { allCalls,encode,hashes,load,meter,next,readBatch,debugResult,validate } from './replay.mjs';
import { execute } from './execute.mjs';
import { open,close } from './lane.mjs';

const flag={type:'boolean'},str={type:'string'};
const {values:opt}=parseArgs({options:{formal:flag,stub:flag,real:flag,out:str,resume:flag,preflight:str,smoke:flag,'fail-debug':flag,'pause-after':str,lanes:str,amend:flag,subject:str,cap:str,stage:str}});
assert(opt.formal && !!opt.stub!==!!opt.real && opt.out,'--formal (--stub | --real) --out runs/formal/NAME');
if (opt.real && (process.env.TRIFOLD_POINT_ID||process.env.TRIFOLD_RUN_ID)) throw Error('Real runs forbidden inside a Point');
const subject=(opt.subject??'main').replace(/^subjects\//,'');
assert(['main','after'].includes(subject),'--subject main or after');
if (opt.real) requireRun(opt.stage,subject);
const lanes=Number(opt.lanes??1);
assert(Number.isInteger(lanes)&&lanes>=1&&lanes<=24,'--lanes 1 to 24');
const stub=!!opt.stub,here=import.meta.dirname,root=dirname(here),out=resolve(opt.out);
assert.equal(process.versions.node.split('.')[0],'24');
if (opt['pause-after']) assert(stub && /^[1-9]\d*$/.test(opt['pause-after']),'stub checkpoints only');
if (opt['fail-debug']) assert(stub && !opt.smoke,'debug fixtures require stub');
if (existsSync(out)) {
  assert(opt.resume && lstatSync(out).isDirectory(),'use a new batch directory');
  assert.equal(load(join(out,'index.json')).config.design,2,'legacy batch is read-only');
}
for (let d=dirname(out);d!==dirname(d);d=dirname(d)) assert(!existsSync(join(d,'index.json')),'nested batch forbidden');
const plan=freeze(undefined,!!opt.smoke,opt.stage);
const budget=batchBudget(plan,opt.cap===undefined?undefined:Number(opt.cap));
const snapshotRoot=join(root,'subjects',subject);
const home=realpathSync(mkdtempSync(join(tmpdir(),'measurement-')));
const index=join(out,'index.json');
const env=process.env;
let app,batch,lock;
function configure() {
  const models={},versions={},proof={},bins={},configs={};
  const input=stub?{}:load(opt.preflight);
  if (!stub) {
    assert.equal(process.platform,'darwin');
    assert(input.pairSeconds>=20.069 && input.claudeSeconds>=12.775 && input.claudeCost>=.0397003);
    const table=readFileSync(join(root,'runs/FORMAL.md'),'utf8').split('\n').filter(x=>/^\| (弱|中|强) /.test(x))
      .map(x=>x.split('|').map(t=>t.trim().replaceAll('`','')));
    for (const [i,t] of ['weak','medium','strong'].entries()) models[t]=table[i][2];
    models.claude=table[2][3];
    assert.equal(new Set(Object.values(models)).size,4);
    for (const h of ['codex','claude']) {
      const dir=realpathSync(env['BENCH_'+h.toUpperCase()+'_DIR']);
      assert(statSync(dir).isDirectory());
      for (const p of [homedir(),join(homedir(),'.codex'),join(homedir(),'.claude'),env.CODEX_HOME,env.CLAUDE_CONFIG_DIR,configs.codex])
        if (p && existsSync(p)) assert.notEqual(dir,realpathSync(p),'dedicated config required');
      for (const f of ['AGENTS.md','CLAUDE.md','hooks.json','agents','config.toml','settings.json','rules'])
        assert(!existsSync(join(dir,f)),'personal config');
      if (existsSync(join(dir,'skills'))) assert(readdirSync(join(dir,'skills')).every(x=>h==='claude'?['synced','.trash'].includes(x):x==='.system'));
      configs[h]=dir;
      bins[h]=realpathSync(execFileSync('/usr/bin/which',[h],{encoding:'utf8'}).trim());
    }
    const grant=dirname(dirname(bins.codex));
    for (const p of [root,home,out,...Object.values(configs)]) assert(grant!==sep && p!==grant&&!p.startsWith(grant+sep),'broad install grant');
    env.PATH=join(here,'no-keychain')+':'+env.PATH;
  }
  for (const k of Object.keys(env)) if (/^(TRIFOLD_|BENCH_|SILO_)/.test(k)) delete env[k];
  Object.assign(env,{HOME:home,CODEX_HOME:configs.codex??home,CLAUDE_CONFIG_DIR:configs.claude??home,
    BENCH_MODE:stub?'stub':'real',BENCH_FORMAL:'1',TRIFOLD_DATA_DIR:join(home,'data')});
  if (!stub) env.BENCH_BIN=bins.codex;
  for (const h of ['codex','claude']) {
    env.BENCH_HARNESS=h;
    const agent=join(here,'handoff/agent.mjs');
    versions[h]=execFileSync(agent,['--version'],{encoding:'utf8',cwd:home,timeout:15000}).trim();
    assert(versions[h]);
  }
  for (const tier of ['weak','medium','strong','claude']) {
    const h=tier==='claude'?'claude':'codex';
    if (stub) models[tier]='fixture-'+tier;
    assert(models[tier] && !/^-|\s|^default$/.test(models[tier]));
    const p=stub?{model:models[tier],version:versions[h],high:true,sentinel:'simulated'}:input[tier];
    assert(p.high===true && p.model===models[tier] && p.version===versions[h],'high preflight mismatch');
    if (!stub) {
      const trace=load(p.trace);
      assert(p.sentinel==='denied' && p.control==='readable' && p.toolsOff===true && p.isolated===true &&
        hash(readFileSync(p.trace))===p.traceSha256,'missing isolation trace');
      for (const k of ['model','version','high','sentinel','control','toolsOff','isolated']) assert.equal(trace[k],p[k]);
      assert(trace.sentinelError && /EACCES|EPERM|denied|not permitted|--restricted confines/i.test(trace.sentinelError));
      assert.equal(trace.install,dirname(dirname(bins[h])));
      assert.equal(realpathSync(trace.config),configs[h]);
    }
    proof[tier]={model:p.model,version:p.version,high:p.high,sentinel:p.sentinel,
      ...(!stub?{control:p.control,toolsOff:p.toolsOff,isolated:p.isolated,traceSha256:p.traceSha256}:{})};
  }
  const scripts=readdirSync(here,{recursive:true}).filter(x=>x.endsWith('.mjs')&&!/batches\/|^public\//.test(x)).sort();
  return {stub,subject,...(opt.stage?{stage:opt.stage}:{}),commit:readFileSync(snapshotRoot+'.commit','utf8').trim(),node:process.version,
    models,versions,proof,configHash:hash(JSON.stringify({configs,bins})),design:2,lanes,smoke:!!opt.smoke,fixture:opt['fail-debug']?'fail-debug':null,
    ...budget,claudeUsdLimit:null,designHash:hash(readFileSync(join(here,'DESIGN.md'))),planSha256:hash(readFileSync(join(here,'PLAN.md'))),
    pairSeconds:input.pairSeconds??21,claudeSeconds:input.claudeSeconds??13,claudeCost:input.claudeCost??.04,
    scripts:Object.fromEntries(scripts.map(f=>[f,hash(readFileSync(join(here,f)))])),
    snapshot:hash(JSON.stringify(['server','shared','bin'].map(d=>hashes(join(snapshotRoot,d)))))};
}
function save() {
  const slim=list=>list.map(({records,...a})=>a);
  const compact={...batch,attempts:slim(batch.attempts),...(batch.pending?{pending:slim(batch.pending)}:{})};
  writeFileSync(index+'.tmp',encode(compact));
  renameSync(index+'.tmp',index);
}
// Both CLIs report account use themselves. Codex writes it to its session log, Claude streams it.
function balance(h,calls) {
  const at=Date.now();
  if (stub) return {at,simulated:true};
  let windows=[],credits=0;
  if (h==='codex') {
    const dir=join(env.CODEX_HOME,'sessions');
    const logs=readdirSync(dir,{recursive:true}).filter(f=>f.endsWith('.jsonl')).map(f=>join(dir,f))
      .sort((a,b)=>statSync(b).mtimeMs-statSync(a).mtimeMs);
    for (const f of logs) {
      const row=readFileSync(f,'utf8').split('\n').findLast(x=>x.includes('"rate_limits":{'));
      if (!row) continue;
      const r=JSON.parse(row).payload.rate_limits;
      windows=[r.primary,r.secondary].filter(Boolean).map(w=>({used:w.used_percent,resetsAt:w.resets_at*1000,weekly:w.window_minutes>=10080}));
      credits=r.credits?.has_credits?Number(r.credits.balance):0;
      break;
    }
  } else {
    const event=calls.flatMap(c=>c.raw).findLast(x=>x.type==='rate_limit_event')??load(opt.preflight).claudeRate;
    windows=Object.values(event.rate_limit_info.unifiedWindows).map(w=>({used:w.utilization*100,resetsAt:w.resetsAt*1000}));
  }
  return account(at,windows,credits);
}
try {
  const config=configure();
  if (!opt.resume) {
    mkdirSync(dirname(out),{recursive:true});
    mkdirSync(out,{mode:0o700});
  }
  // Exclusive creation and the resume lock are scoped to this batch's frozen index.
  mkdirSync(join(out,'.running'));
  lock=true;
  batch=opt.resume?readBatch(out):{config,plan,started:Date.now(),attempts:[],pauses:[],complete:false};
  if (opt.amend) {
    // Only between accepted debug questions and the first formal one. Keeps the old configuration.
    assert(batch.attempts.length===12 && batch.debug?.accepted && !batch.amended && !batch.pending?.length,'too late to amend');
    const fixed=({scripts,designHash,lanes,...c})=>c;
    assert.deepEqual(fixed(config),fixed(batch.config),'only scheduling may change');
    batch.amended={at:Date.now(),after:12,config:batch.config};
    batch.config=config;
  }
  assert.deepEqual(batch.config,config,'frozen configuration drift');
  const calls=validate(batch);
  if (batch.complete) throw Error('already complete');
  if (batch.pauses.at(-1)?.end===null) batch.pauses.at(-1).end=Date.now();
  save();
  app=await open(subject);
  const ready=new Map((batch.pending??[]).map(a=>[a.key,a])),flying=new Map();
  let hold=null,broken=null;
  const halted=a=>a.records.flatMap(r=>r.calls).find(c=>['quota','rate','auth'].includes(c.observation.fault));
  const readings=q=>Object.fromEntries(providers(q).map(h=>[h,balance(h,calls)]));
  const low=before=>({reason:'balance',before,until:Math.max(...Object.values(before).map(b=>b.until??0))});
  function limit(c) {
    const reading=balance(c.harness,calls);
    return {reason:c.observation.fault,reading,until:reading.until??Date.now()+300000};
  }
  function pause(why) {
    batch.pauses.push({start:Date.now(),end:null,...why});save();
    if (why.until) console.log('resume after',why.until);
  }
  function versions() {
    if (stub) return;
    for (const h of ['codex','claude']) {
      env.BENCH_HARNESS=h;
      const version=execFileSync(join(here,'handoff/agent.mjs'),['--version'],{encoding:'utf8',cwd:home,timeout:15000}).trim();
      assert.equal(version,config.versions[h],'CLI version drift');
    }
  }
  const seal=(q,item,before,timeout)=>{
    const {steps,...meta}=q;
    return {...meta,...item,before,timeout,steps:item.records.map(r=>r.step),hashes:hashes(join(out,q.key))};
  };
  function commit(a) {
    batch.attempts.push(a);
    console.log(a.key,calls.length,a.void??'sealed');
  }
  const lane=(q,timeout)=>new Promise((done,fail)=>{
    const child=fork(join(here,'lane.mjs'),{env:{...env}});
    let item;
    child.on('message',x=>{item=x;});
    child.on('error',fail);
    child.on('exit',code=>code===0&&item?done(item):fail(Error('lane failed '+q.key)));
    child.send({q,ctx:{out,stub,subject,stage:opt.stage,timeout,models:config.models,versions:config.versions,fixture:config.fixture}});
  });
  // Starts in frozen order and commits in frozen order. Finished questions wait in `pending`.
  function fill(q) {
    for (const p of [q,...plan.planned.filter(p=>p.phase==='formal')]) {
      if (hold||broken||flying.size>=lanes) return;
      if (ready.has(p.key)||flying.has(p.key)||batch.attempts.some(a=>a.key===p.key)) continue;
      const before=readings(p);
      if (!Object.values(before).every(enough)) {hold=low(before);return;}
      versions();
      assert(!existsSync(join(out,p.key)),'unfinished attempt: inspect before resuming');
      const room=[...flying.values()].reduce((n,f)=>n+f.steps,0)+[...ready.values()].reduce((n,a)=>n+allCalls([a]).length,0);
      if (gate(calls,room+callCount(p),config)) {
        if (!flying.size) hold={reason:'cap'};
        return;
      }
      const timeout=batch.meter?.timeout??600;
      const run=lane(p,timeout).then(item=>{
        const a=seal(p,item,before,timeout),c=halted(a);
        ready.set(p.key,a);
        batch.pending=[...ready.values()];
        save();
        if (c) hold??=limit(c);
      }).catch(e=>{broken??=e;}).finally(()=>flying.delete(p.key));
      flying.set(p.key,{run,steps:callCount(p)});
    }
  }
  for (;;) {
    const q=next(batch);
    if (!q) {
      batch.complete=true;
      batch.ended=Date.now();
      validate({...readBatch(out),complete:true,ended:batch.ended});
      save();
      break;
    }
    if (batch.attempts.length===Number(opt['pause-after'])) {
      await Promise.all([...flying.values()].map(f=>f.run));
      pause({reason:'stub checkpoint'});break;
    }
    if (lanes>1 && q.phase==='formal') {
      while (!ready.has(q.key)) {
        fill(q);
        if (!flying.size) break;
        await Promise.race([...flying.values()].map(f=>f.run));
      }
      if (broken) {
        await Promise.all([...flying.values()].map(f=>f.run));
        throw broken;
      }
      if (!ready.has(q.key)) {pause(hold);break;}
      const a=ready.get(q.key),used=new Set(calls.map(c=>c.sessionId).filter(Boolean));
      assert(allCalls([a]).every(c=>!used.has(c.sessionId)),'reused session across questions');
      calls.push(...allCalls([a]));
      ready.delete(q.key);
      batch.pending=[...ready.values()];
      commit(a);save();
      continue;
    }
    if (hold) {pause(hold);break;}
    if (gate(calls,callCount(q),config)) {pause({reason:'cap'});break;}
    assert(!existsSync(join(out,q.key)),'unfinished attempt: inspect before resuming');
    const before=readings(q);
    if (!Object.values(before).every(enough)) {pause(low(before));break;}
    versions();
    const timeout=(q.phase==='conflict'?batch.meter?.parallel:batch.meter?.timeout)??600;
    const item=await execute(q,{app,home,out,stub,calls,timeout,...config});
    const a=seal(q,item,before,timeout);
    commit(a);
    const debugged=!config.smoke && !config.stage && batch.attempts.length===12;
    if (debugged) {
      batch.debug=debugResult(batch.attempts);
      batch.meter=meter(calls,config);
      console.log(JSON.stringify({debug:batch.debug,meter:batch.meter}));
      if (!batch.debug.accepted) batch.stop='debug failed';
    }
    save();
    if (debugged) validate(readBatch(out));
    const halt=halted(a);
    if (halt && !batch.stop) {pause(limit(halt));break;}
  }
  console.log(out,allCalls(batch.attempts).length,batch.stop??(batch.complete?'complete':'paused'));
} finally {
  if (app) {
    await close(app);
  }
  if (lock) rmSync(join(out,'.running'),{recursive:true});
  rmSync(home,{recursive:true,force:true});
}

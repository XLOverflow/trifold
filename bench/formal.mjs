import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir,tmpdir } from 'node:os';
import { dirname,join,resolve,sep } from 'node:path';
import { parseArgs } from 'node:util';
import { calibration,freeze,standard,providers,enough,numbers,question } from './plan.mjs';
import { hash } from './handoff/problem.mjs';
import { allCalls,encode,hashes,load,meter,next,readBatch,selection,validate } from './replay.mjs';
import { execute } from './execute.mjs';

const flag={type:'boolean'},str={type:'string'};
const {values:opt}=parseArgs({options:{formal:flag,stub:flag,real:flag,out:str,resume:flag,preflight:str,smoke:flag,'pause-after':str}});
assert(opt.formal && !!opt.stub!==!!opt.real && opt.out,'--formal (--stub | --real) --out runs/formal/NAME');
if (opt.real && (process.env.TRIFOLD_POINT_ID||process.env.TRIFOLD_RUN_ID)) throw Error('Real runs forbidden inside a Point');
const stub=!!opt.stub,here=import.meta.dirname,root=dirname(here),out=resolve(opt.out);
assert.equal(process.versions.node.split('.')[0],'24');
if (opt['pause-after']) assert(stub && /^[1-9]\d*$/.test(opt['pause-after']),'stub checkpoints only');
const home=realpathSync(mkdtempSync(join(tmpdir(),'measurement-')));
const index=join(out,'index.json');
const env=process.env;
let app,batch,lock;
// Rehearsal material: reserved numbers that the standard scale never draws.
const rehearsal=opt.smoke?[question('formal',numbers[60],3,0),question('conflict',numbers[61],3,0),question('conflict',numbers[62],3,1)]:null;
assert(!(opt.smoke&&opt.resume));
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
  const scripts=readdirSync(here,{recursive:true}).filter(x=>x.endsWith('.mjs')&&!x.includes('batches/')).sort();
  return {stub,commit:readFileSync(join(root,'subjects/main.commit'),'utf8').trim(),node:process.version,
    models,versions,proof,configHash:hash(JSON.stringify({configs,bins})),cap:1640,claudeUsdLimit:null,standard,screen:calibration,
    pairSeconds:input.pairSeconds??21,claudeSeconds:input.claudeSeconds??13,claudeCost:input.claudeCost??.04,
    scripts:Object.fromEntries(scripts.map(f=>[f,hash(readFileSync(join(here,f)))])),
    snapshot:hash(JSON.stringify(['server','shared','bin'].map(d=>hashes(join(root,'subjects/main',d)))))};
}
function save() {
  const compact={...batch,attempts:batch.attempts.map(({records,...a})=>a)};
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
      windows=[r.primary,r.secondary].filter(Boolean).map(w=>({used:w.used_percent,resetsAt:w.resets_at*1000}));
      credits=r.credits?.has_credits?Number(r.credits.balance):0;
      break;
    }
  } else {
    const event=calls.flatMap(c=>c.raw).findLast(x=>x.type==='rate_limit_event')??load(opt.preflight).claudeRate;
    windows=Object.values(event.rate_limit_info.unifiedWindows).map(w=>({used:w.utilization*100,resetsAt:w.resetsAt*1000}));
  }
  assert(windows.length,'no account reading for '+h);
  const full=windows.filter(w=>w.resetsAt>at&&w.used>=95);
  const remaining=Math.max(0,Math.min(...windows.map(w=>w.resetsAt>at?100-w.used:100)));
  // Existing Codex credits take over when the weekly window is spent. Nothing is ever bought.
  const pause=full.length>0&&!(credits>0);
  return {at,remaining:pause?remaining:Math.max(remaining,1),precision:1,pause,credits,until:pause?Math.max(...full.map(w=>w.resetsAt)):null};
}
try {
  const config=configure();
  assert.equal(config.commit,'57adb8f');
  if (!opt.resume) {
    mkdirSync(dirname(out),{recursive:true});
    mkdirSync(out,{mode:0o700});
  }
  mkdirSync(join(out,'.running'));
  lock=true;
  batch=opt.resume?readBatch(out):{config,started:Date.now(),attempts:[],pauses:[],complete:false};
  assert.deepEqual(batch.config,config,'frozen configuration drift');
  const calls=validate(batch);
  if (batch.complete) throw Error('already complete');
  if (batch.pauses.at(-1)?.end===null) batch.pauses.at(-1).end=Date.now();
  save();
  const {startServer}=await import('../subjects/main/server/src/index.ts');
  app=startServer({port:0,host:'127.0.0.1',dataDir:env.TRIFOLD_DATA_DIR,seed:false});
  app.server.listen(0,'127.0.0.1');
  await once(app.server,'listening');
  assert.notEqual(app.server.address().port,4319);
  for (;;) {
    const q=rehearsal?rehearsal[batch.attempts.length]:next(batch);
    if (!q) {batch.complete=true;batch.ended=Date.now();save();break;}
    if (batch.attempts.length===Number(opt['pause-after'])) {
      batch.pauses.push({start:Date.now(),end:null,reason:'stub checkpoint'});save();break;
    }
    assert(!existsSync(join(out,q.key)),'unfinished attempt: inspect before resuming');
    const before={};
    for (const h of providers(q)) before[h]=balance(h,calls);
    if (!Object.values(before).every(enough)) {
      batch.pauses.push({start:Date.now(),end:null,reason:'balance',before});save();
      console.log('resume after',Math.max(...Object.values(before).map(b=>b.until??0)));break;
    }
    if (!stub) {
      for (const h of ['codex','claude']) {
        env.BENCH_HARNESS=h;
        const version=execFileSync(join(here,'handoff/agent.mjs'),['--version'],{encoding:'utf8',cwd:home,timeout:15000}).trim();
        assert.equal(version,config.versions[h],'CLI version drift');
      }
    }
    const timeout=(q.phase==='conflict'?batch.meter?.parallel:batch.meter?.timeout)??600;
    const item=await execute(q,{app,home,out,stub,calls,timeout,...config});
    const {steps,...meta}=q;
    const a={...meta,...item,before,timeout,steps:item.records.map(r=>r.step),hashes:hashes(join(out,q.key))};
    batch.attempts.push(a);
    save();
    console.log(q.key,calls.length,item.void??'sealed');
    if (item.void) {batch.pauses.push({start:Date.now(),end:null,reason:item.void});save();break;}
    if (calls.length===36 && !rehearsal) {
      batch.afterMeter=balance('codex',calls);
      batch.meter=meter(calls,config);
      console.log(batch.meter);
      if (batch.afterMeter.pause) batch.pauses.push({start:Date.now(),end:null,reason:'meter'});
      save();
      if (batch.afterMeter.pause) break;
    }
    if (batch.attempts.length===24) {
      validate(batch);
      const pick=selection(batch.attempts);
      assert(pick.accepted,'confirmation failed');
      batch.plan=freeze(pick.level);
      save();
    }
  }
  console.log(out,allCalls(batch.attempts).length,batch.complete?'complete':'paused');
} finally {
  if (app) {
    await app.runner.shutdown();
    await new Promise(done=>app.server.close(done));
    app.store.close();
    assert(!app.server.listening && !app.runner.getLiveRunIds().length);
  }
  if (lock) rmSync(join(out,'.running'),{recursive:true});
  rmSync(home,{recursive:true,force:true});
}

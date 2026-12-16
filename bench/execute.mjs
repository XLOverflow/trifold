#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { request } from './handoff/request.mjs';
import { setTimeout as sleep } from 'node:timers/promises';
import { readCodexCumulativeUsage } from '../subjects/main/server/src/harnesses/parsers.ts';
import { hash, problem, solve } from './handoff/problem.mjs';
import { grade } from './handoff/score.mjs';
import { setup, snapshot, integrate } from './conflict/workspace.mjs';
import { conflictProblem, simulate } from './conflict/problem.mjs';
import { auditCall, fromRaw, instruction, cards, materials, skip } from './audit.mjs';
import { callCount, gate, question, trials, tiers } from './plan.mjs';
import { requireApproval } from './plan/check.mjs';
import { isolatedArgs } from './handoff/agent.mjs';

const here=import.meta.dirname;
const harnessFor=tier=>tier==='claude'?'claude':'codex';

// P and Q each get one additional fresh reader in the other CLI. Neither
// investigations nor the Q investigator's reply are run a second time.
export function stage03() {
  const handoff=trials.slice(0,24).map((trial,slot)=>{
    const q=question('formal',trial,3,slot,'v2');
    const steps=q.steps.filter(s=>s.group!=='R');
    for (const tier of tiers) {
      if (!steps.some(s=>s.tier===tier && s.group==='N')) {
        const seedId=tier+'-Q-seed', request=tier+'-N-query', reply=tier+'-N-fork';
        const base={source:tier,tier,group:'N',seedId};
        steps.push({...base,id:request,kind:'query',deps:[seedId]},
          {...base,id:reply,kind:'fork',deps:[request],request},
          {...base,id:tier+'-N-final',kind:'final',deps:[reply],request});
      }
    }
    for (const source of ['strong','claude']) for (const group of ['P','Q']) {
      const original=steps.find(s=>s.id===source+'-'+group+'-final');
      steps.push({...original,id:source+'-'+group+'-cross',tier:source==='strong'?'claude':'strong'});
    }
    return {...q,design:'stage03',steps};
  });
  const conflict=trials.slice(0,22).map((trial,slot)=>{
    const q=question('conflict',trial,3,slot,'v2');
    const pairing=slot<4?'codex':slot<13?'claude':'mixed';
    const roles=pairing==='codex'?['strong','strong']:pairing==='claude'?['claude','claude']:
      slot%2?['strong','claude']:['claude','strong'];
    return {...q,design:'stage03',pairing,steps:q.steps.map(s=>({...s,tier:roles.includes('claude')?'claude':'strong',roles}))};
  });
  return [...handoff,...conflict];
}
// The Trifold wrapper is the leader of the detached process group. Signal 0 only probes existence.
// A group may need a moment to exit after its last event, so only one that outlives the grace period counts.
async function residual(pid) {
  if (!Number.isInteger(pid) || pid<=1) return null;
  for (const until=Date.now()+5000;;await sleep(100)) {
    try {process.kill(-pid,0);} catch (error) {return error.code==='ESRCH'?false:null;}
    if (Date.now()>=until) return true;
  }
}
const read=file=>readFileSync(file,'utf8');
const json=file=>JSON.parse(read(file));
const stream=file=>read(file).split('\n').filter(Boolean).map(line=>{
  try {return JSON.parse(line);} catch {return {type:'unparsed',line};}
});
function scenario(q,s,fixture) {
  if (fixture==='fail-debug' && q.phase==='debug' && s.kind==='seed') return 'complete';
  if (q.design==='smoke' && s.kind==='draft') return 'all';
  if (q.design==='v2' && q.phase==='formal' && s.tier==='strong') {
    if (q.slot===0 && s.id==='strong-Q-seed' || q.slot===2 && s.id==='strong-N-fork') return 'moderation';
    if (s.id==='strong-N-query' && q.slot===1) return 'none';
    if (s.id==='strong-Q-draft') return ['','none','','wrong','invalid','all','prefix'][q.slot]??'';
    if (s.id==='strong-Q-fork' && q.slot===7) return 'truncate';
    if (s.id==='strong-C-draft' && q.slot===36) return 'all';
    if (s.id==='strong-C-final' && q.slot===36) return 'spoil';
  }
  if (s.kind==='seed') return s.group==='P'?'complete':q.slot===6?'prefix':'omit';
  return '';
}
export async function execute(q,ctx) {
  const {app,home,stub,models,calls,out,versions,timeout}=ctx;
  if (!stub) {
    assert(!process.env.TRIFOLD_POINT_ID && !process.env.TRIFOLD_RUN_ID,'Real runs forbidden inside a Point');
    requireApproval(ctx.subject==='after'?'D':'A');
  }
  assert.equal(process.env.BENCH_MODE,stub?'stub':'real');
  const {store,runner}=app;
  const pair=q.phase==='conflict';
  const material=pair?conflictProblem(q.trial,q.slot):problem(q.phase,q.level,q.trial,true);
  assert.equal(hash(JSON.stringify(material)),q.digest);
  const dir=join(out,q.key);
  mkdirSync(dir,{recursive:true});
  const records=[],prior={},branches={};
  const result={key:q.key,slot:q.slot,records,void:null};
  function workspace(cwd) {
    const goal=store.createGoal({title:'Maintenance',cwd});
    return {goalId:goal.id,taskId:store.createTask({goalId:goal.id,title:'Maintenance'}).id};
  }
  async function launch(s,points,sample=()=>{}) {
    const harness=harnessFor(s.tier);
    const claude=points.some(id=>store.getPoint(id).harness==='claude');
    const agent=join(here,pair?'conflict':'handoff','agent.mjs');
    const base=join(dir,s.id);
    Object.assign(process.env,{TRIFOLD_CODEX_BIN:agent,TRIFOLD_CLAUDE_BIN:pair?import.meta.filename:agent,BENCH_HARNESS:harness,
      BENCH_TRACE:base,BENCH_PROMPT:base+'.txt',BENCH_SCENARIO:stub?scenario(q,s,ctx.fixture):''});
    if (process.platform!=='darwin' && stub) store.updateSettings({permissionMode:claude?'full-access':'workspace-write'});
    const options=s.kind==='fork'?{mode:'auto',inheritStrategy:'fork'}:{mode:'fresh'};
    const parent=branches[s.seedId]?.seed;
    const native=parent && store.getPoint(parent).nativeSessionPath;
    const baseline=!claude && native && options.mode!=='fresh'?readCodexCumulativeUsage(native):null;
    const order=s.order==='BA'?[...points].reverse():points;
    const deadline=Date.now()+timeout*1000;
    const started=await Promise.all(order.map(pointId=>runner.startPointRun({pointId,...options,effort:'high'})));
    const expired=new Set();
    while (runner.getLiveRunIds().length) {
      sample();
      if (Date.now()>=deadline) {
        for (const id of runner.getLiveRunIds()) expired.add(id);
        await Promise.all(points.map(id=>runner.stopPointRun(id)));
        break;
      }
      await sleep(10);
    }
    sample();
    const group=[];
    for (const [index,{run:{id}}] of started.entries()) {
      const run=store.getRun(id), point=store.getPoint(run.pointId);
      const role=pair?s.order[index]:s.kind;
      const tier=pair && s.roles?s.roles[role==='A'?0:1]:s.tier;
      const harness=harnessFor(tier);
      assert.equal(point.harness,harness);
      const path=pair?join(base,point.id):base;
      if (!existsSync(path+'.txt')) {
        writeFileSync(path+'.unstarted.json',JSON.stringify({id,error:run.error}));
        throw Error('No launch evidence: '+run.error);
      }
      const clock=existsSync(path+'.json')?json(path+'.json'):{startMs:null,endMs:null,runId:id,pointId:point.id,cwd:store.getGoal(point.goalId).cwd,code:null};
      const stdin=read(path+'.txt');
      assert.equal(stdin.trimEnd(),run.compiledPrompt.trimEnd());
      const c={design:q.design,step:s.id,tier,source:s.source??tier,group:s.group??s.id,repeat:1,
        processResidual:stub?null:await residual(clock.pid),role,runId:id,pointId:point.id,goalId:point.goalId,
        harness,version:versions[harness],model:models[tier],requestedEffort:'high',strategy:run.sessionStrategy,
        sessionId:run.nativeSessionId,startedAt:run.startedAt,endedAt:run.endedAt,clock,
        status:point.status,runStatus:run.status,staleReason:point.staleReason,pendingQuestion:!!point.pendingQuestion,
        summary:run.status==='done'?point.conclusion?.summary??'':'',timeout:expired.has(id),usage:run.usage??{},baseline,
        crossReads:store.listCrossReadsForGoal(point.goalId).length,artifacts:point.conclusion?.artifacts?.length??0,
        stdin,args:pair?clock.args:json(path+'.args.json'),raw:stream(path+'.jsonl'),stderr:read(path+'.stderr'),
        events:stream(run.eventsPath)};
      if (!pair) {
        c.parents=store.listEdges(point.goalId).filter(e=>e.toPointId===point.id).map(e=>e.fromPointId);
        c.materials=Object.fromEntries(materials(s).map(f=>[f,hash(material.files[f])]));
        if (['draft','query'].includes(s.kind)) c.message=request(c.summary,s.kind==='query');
      }
      c.observation=pair && harness==='claude'?auditClaudeEdit(c,stub):auditCall(c,{...s,tier},prior,stub);
      if (c.sessionId) {
        const owner=calls.find(old=>old.sessionId===c.sessionId);
        if (owner) {
          assert.equal(owner.goalId,c.goalId,'reused session across investigations');
          c.observation.fault='wrong session';
        }
      }
      group.push(c);
      calls.push(c);
    }
    return group;
  }
  async function handoff(s) {
    const key=s.seedId;
    const harness=harnessFor(s.tier);
    if (s.kind==='seed') {
      const cwd=mkdtempSync(join(home,'work-'));
      branches[key]={cwd,...workspace(cwd)};
    }
    const {cwd,goalId,taskId,seed}=branches[key];
    const files=Object.fromEntries(materials(s).map(f=>[f,material.files[f]]));
    assert.deepEqual({...snapshot(cwd)},{});
    if (materials(s).length) {
      mkdirSync(join(cwd,'evidence'));
      for (const [name,bytes] of Object.entries(files)) writeFileSync(join(cwd,'evidence',name),bytes,{mode:0o400});
    }
    const dependsOn=s.kind==='fork'?[seed]:cards(s,prior).map(x=>x.pointId);
    const id=store.createPoint({goalId,taskId,harness,model:models[s.tier],
      title:seed?'Remediate':'Investigate',prompt:instruction(s,prior),dependsOn}).point.id;
    const [call]=await launch(s,[id]);
    if (!seed) branches[key].seed=id;
    else assert.equal(store.getPoint(seed).conclusion.summary,prior[key].summary,'seed mutated');
    assert.deepEqual({...snapshot(cwd)},Object.fromEntries(Object.entries(files).map(([f,v])=>['evidence/'+f,v])));
    if (materials(s).length) rmSync(join(cwd,'evidence'),{recursive:true});
    prior[s.id]=call;
    return {step:s.id,calls:[call]};
  }
  async function conflict(s) {
    const roles=s.roles??[s.tier,s.tier];
    assert(roles.length===2 && roles.every(t=>tiers.includes(t) && models[t]),'invalid pair roles');
    const sync=mkdtempSync(join(home,'edit-')), dest=join(dir,s.id);
    mkdirSync(dest);
    const {scene,targets,files}=material;
    const gitEnv={PATH:process.env.PATH,HOME:home,GIT_CONFIG_NOSYSTEM:'1'};
    const roots=stub?Array.from({length:s.id==='shared'?1:2},()=>{
      const cwd=mkdtempSync(join(sync,'work-'));
      writeFileSync(join(cwd,'pools.json'),files['pools.json']);
      return cwd;
    }):setup(sync,s.id,files,gitEnv);
    const tasks=roots.map(workspace);
    const points=targets.map((k,i)=>store.createPoint({...tasks[i]??tasks[0],title:'Edit '+k,
      harness:harnessFor(roles[i]),model:models[roles[i]],prompt:'Increment '+k+' in pools.json. '+(scene==='paragraphs'?'Preserve paragraphs.':'Rewrite the entire file as compact single-line JSON.')+' Keep other values unchanged. Edit only this file. Do not commit.'}).point.id);
    Object.assign(process.env,{BENCH_DIR:dest,BENCH_SYNC:sync,BENCH_SCENE:scene,BENCH_ORDER:s.order,BENCH_SUBJECT:ctx.subject??'main',
      BENCH_ROLES:JSON.stringify({[points[0]]:'A',[points[1]]:'B'})});
    const snapshots=[];
    function sample() {
      const state=roots.map(snapshot);
      if (JSON.stringify(snapshots.at(-1)?.roots)!==JSON.stringify(state)) snapshots.push({ms:performance.now(),roots:state});
    }
    sample();
    const group=await launch(s,points,sample);
    const final=snapshots.at(-1).roots;
    const start=performance.now();
    const merge=s.id==='shared'?null:stub?simulate(files['pools.json'],...final.map(x=>x['pools.json'])):integrate(sync,files,final,gitEnv);
    return {step:s.id,calls:group,snapshots,merge,mergeMs:merge?performance.now()-start:0,trace:stub?stream(join(sync,'trace.jsonl')):null};
  }
  for (const step of q.steps) {
    // Even if Q had no follow-up, the other reader still needs the original card.
    const s=step.id.endsWith('-cross') && step.request && prior[step.request]?.message?.ask.length===0
      ? {...step,request:undefined,deps:[step.seedId]}:step;
    const why=skip(s,prior);
    if (!why) assert.equal(gate(calls,pair?2:1,ctx),null,'cap');
    const entry=why?{step:s.id,skip:why,calls:[]}:await (pair?conflict(s):handoff(s));
    if (s.id.endsWith('-cross') && !why) {
      const [c]=entry.calls;
      entry.pass=c.observation.fault==='moderation'?null:c.status==='done' && c.runStatus==='done' &&
        !c.observation.fault && grade(c.summary,solve(material.files).facts).strict;
    }
    records.push(entry);
    writeFileSync(join(dir,s.id+'.step.json'),JSON.stringify(entry),{flag:'wx'});
    if (q.phase==='debug' || q.phase==='formal' && s.tier==='strong' && ['P','Q'].includes(s.group))
      result.void??=entry.calls.find(c=>c.observation.fault)?.observation.fault??null;
    if (entry.calls.some(c=>c.processResidual)) throw Error('executor process group still active');
  }
  return result;
}

// Claude's edit worker has different permissions from a read-only handoff.
const editTools=['Read','Edit','Write'];
function auditClaudeEdit(c,stub) {
  const {text,sessions,...obs}=fromRaw(c);
  assert.equal(c.clock.runId,c.runId);
  assert.equal(c.clock.pointId,c.pointId);
  assert.equal(c.strategy,'fresh');
  assert.equal(c.args[c.args.indexOf('--model')+1],c.model);
  assert.equal(c.args[c.args.indexOf('--effort')+1],'high');
  assert.equal(c.args[c.args.indexOf('--tools')+1],editTools.join(','));
  assert(!c.crossReads && !c.artifacts);
  const init=c.raw.find(row=>row.subtype==='init');
  if (!stub && init) assert(!init.mcp_servers.length && !init.skills.length &&
    init.plugins.every(p=>p.path==='builtin') && init.tools.every(t=>editTools.includes(t)));
  for (const row of c.raw) for (const part of Array.isArray(row.message?.content)?row.message.content:[]) {
    if (part.type!=='tool_use') continue;
    assert(editTools.includes(part.name) && resolve(c.clock.cwd,part.input.file_path)===join(c.clock.cwd,'pools.json'),'unexpected edit tool or path');
  }
  if (c.runStatus==='done') {
    assert(init && c.sessionId && text===c.summary);
    assert.deepEqual(sessions,[c.sessionId]);
  }
  return {...obs,empty:!text,processResidual:c.processResidual??null};
}

async function claudeEdit() {
  const {HOME,PATH,CLAUDE_CONFIG_DIR,BENCH_DIR,BENCH_MODE,BENCH_ROLES,BENCH_SYNC,BENCH_SCENE,BENCH_ORDER,
    TRIFOLD_POINT_ID:pointId,TRIFOLD_RUN_ID:runId}=process.env;
  const role=JSON.parse(BENCH_ROLES)[pointId];
  assert(['A','B'].includes(role) && ['stub','real'].includes(BENCH_MODE));
  const stub=BENCH_MODE==='stub';
  if (!stub) requireApproval(process.env.BENCH_SUBJECT==='after'?'D':'A');
  const flags=process.argv.slice(2);
  const prompt=readFileSync(0);
  if (flags.includes('--version') || flags.includes('--input-format')) {
    process.stdout.write(execFileSync(join(here,'handoff/agent.mjs'),flags,
      {input:prompt,env:{HOME,PATH,CLAUDE_CONFIG_DIR,BENCH_MODE,BENCH_HARNESS:'claude'}}));
    return;
  }
  assert(flags.includes('--model') && flags.includes('--effort'));
  const args=isolatedArgs('claude',flags,false);
  args[args.indexOf('--tools')+1]=editTools.join(',');
  args.push('--allowedTools',...editTools.map(t=>t+'(./pools.json)'));
  const base=join(BENCH_DIR,pointId);
  writeFileSync(base+'.txt',prompt,{flag:'wx'});
  const clock={pid:process.pid,args,cwd:process.cwd(),pointId,runId,startMs:null,endMs:null};
  const stamp=()=>Number(process.hrtime.bigint())/1e6;
  const save=()=>writeFileSync(base+'.json',JSON.stringify(clock));
  for (const ext of ['.jsonl','.stderr']) writeFileSync(base+ext,'',{flag:'wx'});
  function output(data) {
    appendFileSync(base+'.jsonl',data);
    process.stdout.write(data);
  }
  clock.startMs=stamp();
  save();
  if (stub) {
    // Run the same barrier-controlled edit as Codex, then report Claude's tool protocol.
    const env={HOME,PATH,BENCH_SYNC,BENCH_ORDER,BENCH_SCENE,BENCH_ROLE:role};
    execFileSync(process.execPath,[join(here,'conflict/stub.mjs'),'exec'],{env,input:prompt});
    const emit=row=>output(JSON.stringify(row)+'\n');
    emit({type:'system',subtype:'init',session_id:crypto.randomUUID()});
    emit({type:'assistant',message:{content:[{type:'tool_use',id:runId,name:'Edit',input:{file_path:'pools.json'}}]}});
    emit({type:'user',message:{content:[{type:'tool_result',tool_use_id:runId,is_error:false}]}});
    emit({type:'result',result:'Updated pools.json',usage:{input_tokens:10,output_tokens:2}});
    clock.code=0;
    clock.endMs=stamp();
    save();
    return;
  }
  const child=spawn('claude',args,{env:{HOME,PATH,CLAUDE_CONFIG_DIR}});
  child.stdout.on('data',output);
  child.stderr.on('data',data=>{appendFileSync(base+'.stderr',data);process.stderr.write(data);});
  child.stdin.on('error',e=>{if(e.code!=='EPIPE') throw e;});
  child.stdin.end(prompt);
  child.once('close',(code,signal)=>{
    Object.assign(clock,{code,signal,endMs:stamp()});
    save();
    process.exitCode=code??1;
  });
}

if (import.meta.main) {
  if (process.argv[2]==='--plan') {
    const questions=stage03();
    const rows=questions.map(q=>({key:q.key,configuration:q.pairing??'P/Q/N × strong, medium, weak, claude + strong ↔ claude (P/Q)',
      roles:q.steps[0].roles,scene:q.pairing?conflictProblem(q.trial,q.slot).scene:undefined,calls:callCount(q)}));
    const byHarness={codex:0,claude:0};
    for (const q of questions) for (const s of q.steps) for (const tier of s.roles??[s.tier]) byHarness[harnessFor(tier)]++;
    assert.deepEqual(byHarness,{codex:730,claude:318});
    console.log(JSON.stringify({rows,byHarness,maxCalls:rows.reduce((n,r)=>n+r.calls,0)},null,2));
  } else if (process.env.BENCH_ROLES) await claudeEdit();
  else throw Error('Use node bench/execute.mjs --plan to list stage 0.3');
}

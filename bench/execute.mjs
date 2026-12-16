import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { request } from './handoff/request.mjs';
import { setTimeout as sleep } from 'node:timers/promises';
import { readCodexCumulativeUsage } from '../subjects/main/server/src/harnesses/parsers.ts';
import { hash, problem } from './handoff/problem.mjs';
import { setup, snapshot, integrate } from './conflict/workspace.mjs';
import { conflictProblem, simulate } from './conflict/problem.mjs';
import { auditCall, instruction, cards, materials, skip } from './audit.mjs';
import { gate } from './plan.mjs';

const here=import.meta.dirname;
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
    const claude=s.tier==='claude',harness=claude?'claude':'codex';
    const agent=join(here,pair?'conflict':'handoff','agent.mjs');
    const base=join(dir,s.id);
    Object.assign(process.env,{TRIFOLD_CODEX_BIN:agent,TRIFOLD_CLAUDE_BIN:agent,BENCH_HARNESS:harness,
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
      const path=pair?join(base,point.id):base;
      if (!existsSync(path+'.txt')) {
        writeFileSync(path+'.unstarted.json',JSON.stringify({id,error:run.error}));
        throw Error('No launch evidence: '+run.error);
      }
      const clock=existsSync(path+'.json')?json(path+'.json'):{startMs:null,endMs:null,runId:id,pointId:point.id,cwd:store.getGoal(point.goalId).cwd,code:null};
      const stdin=read(path+'.txt');
      assert.equal(stdin.trimEnd(),run.compiledPrompt.trimEnd());
      const c={design:q.design,step:s.id,tier:s.tier,source:s.source??s.tier,group:s.group??s.id,repeat:1,
        processResidual:stub?null:await residual(clock.pid),role:pair?s.order[index]:s.kind,runId:id,pointId:point.id,goalId:point.goalId,
        harness,version:versions[harness],model:models[s.tier],requestedEffort:'high',strategy:run.sessionStrategy,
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
      c.observation=auditCall(c,s,prior,stub);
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
    const harness=s.tier==='claude'?'claude':'codex';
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
      harness:'codex',model:models.strong,prompt:'Increment '+k+' in pools.json. '+(scene==='paragraphs'?'Preserve paragraphs.':'Rewrite the entire file as compact single-line JSON.')+' Keep other values unchanged. Edit only this file. Do not commit.'}).point.id);
    Object.assign(process.env,{BENCH_DIR:dest,BENCH_SYNC:sync,BENCH_SCENE:scene,BENCH_ORDER:s.order,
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
  for (const s of q.steps) {
    const why=skip(s,prior);
    if (!why) assert.equal(gate(calls,pair?2:1,ctx),null,'cap');
    const entry=why?{step:s.id,skip:why,calls:[]}:await (pair?conflict(s):handoff(s));
    records.push(entry);
    writeFileSync(join(dir,s.id+'.step.json'),JSON.stringify(entry),{flag:'wx'});
    if (q.phase==='debug' || q.phase==='formal' && s.tier==='strong' && ['P','Q'].includes(s.group))
      result.void??=entry.calls.find(c=>c.observation.fault)?.observation.fault??null;
    if (entry.calls.some(c=>c.processResidual)) throw Error('executor process group still active');
  }
  return result;
}

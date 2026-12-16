import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { request } from './handoff/request.mjs';
import { account, budget, standard, trials, choose, diagnostics, enough, providers, freeze, gate, nextQuestion, numbers, question, reason } from './plan.mjs';
import { allCalls, meter, readBatch, validate,scorePaths } from './replay.mjs';
import { analyze } from './analyze.mjs';
import { skip, inert, fromRaw, instruction, materials } from './audit.mjs';
import { problem, solve } from './handoff/problem.mjs';
import { grade } from './handoff/score.mjs';
import { decision, noninferiority, missingSensitivity, exact, paired, pValue, sensitivity, describe } from './stats.mjs';
import { prepareFormal,verifyFormal } from './evidence/formal.mjs';
import { publish,readBundle } from './evidence/export.mjs';

test('all planning envelopes, standard counts, disjoint seeds and ordering constraints',()=>{
  assert.deepEqual(budget(standard),{min:996,max:1476,cap:1640});
  assert.deepEqual(budget([12,0,6,6,0,0,0,2]),{min:300,max:348,cap:390});
  assert.deepEqual(budget([60,60,20,12,48,36,12,6]),{min:1512,max:2472,cap:2766});
  const plan=freeze(2);
  assert.equal(new Set(numbers).size,66);
  assert.equal(plan.planned.length,66);
  assert.equal(question('formal',466,2,0).steps.length,41);
  assert.throws(()=>question('formal',467,2,0));
  let min=132,max=132;
  for (const q of plan.planned) {
    const ids=new Set();
    for (const s of q.steps) {
      assert(s.deps.every(k=>ids.has(k)));
      if (s.kind==='ask') assert(q.steps.filter(x=>x.kind==='cross'||x.kind==='seed').every(x=>ids.has(x.id)));
      assert(!ids.has(s.id)); ids.add(s.id);
      const n=s.kind==='pair'?2:1;
      max+=n;
      if (s.kind!=='ask' && !(s.kind==='redo'&&s.group!=='review')) min+=n;
    }
  }
  assert.deepEqual([min,max],[996,1476]);
  assert.equal(choose([{level:1,B:0,K:0,solo:6},{level:2,B:2,K:5,solo:4}]),null);
  assert.equal(choose([{level:2,B:2,K:5,solo:6},{level:1,B:5,K:2,solo:5}]),1);
});

test('terminal evidence only, replacement of whole slots, no parallel replacement, reserves exhausted',()=>{
  const diag=diagnostics('HTTP 429 Too Many Requests');
  const input={code:1,failed:true,diagnostic:diag};
  assert.equal(reason(input),'rate');
  assert.equal(reason({...input,timeout:true}),null);
  assert.equal(reason({...input,failed:false,code:0}),null);
  assert.equal(reason({...input,diagnostic:[]}),null);
  const plan=freeze(1);
  const attempts=[];
  for (const q of [plan.planned[0],...plan.reserves]) {
    assert.equal(nextQuestion(plan,attempts).key,q.key);
    attempts.push({...q,void:'rate'});
  }
  assert.equal(nextQuestion(plan,attempts).slot,1);
  assert.equal(nextQuestion(plan,[...plan.planned.slice(0,48),{...plan.planned[48],void:'auth'}]).key,plan.planned[49].key);
  assert.throws(()=>nextQuestion(plan,[plan.planned[1]]));
  assert.equal(skip({kind:'ask',deps:['first','cross']},{first:{status:'done',runStatus:'done',issues:['null']}}),null);
});

test('only call count caps the batch, each participating account must cover its question',()=>{
  assert.equal(gate([{tier:'claude',usage:{costUsd:30}},{tier:'claude'}]),null);
  assert.equal(gate(Array(1657),2),'cap');
  assert.equal(gate(Array(1657),1),null);
  assert.deepEqual(providers(question('formal',401,1,23)),['codex','claude']);
  assert.deepEqual(providers(question('formal',401,1,24)),['codex']);
  assert(enough({remaining:80,precision:1,pause:false}));
  assert(!enough({remaining:1,precision:1,pause:true}));
  assert(!enough({remaining:0,precision:1,pause:false}));
  const rows=Array(36).fill({usage:{durationMs:85000,inputTokens:1,outputTokens:2}});
  const m=meter(rows,{pairSeconds:120,claudeSeconds:20});
  assert.equal(m.timeout,255);assert.equal(m.parallel,360);
  rows[1]={timeout:true};
  assert.throws(()=>meter(rows,{}));
});

test('exact inference, zero denominators, sensitivity extremes and deterministic bootstrap',()=>{
  assert.equal(pValue(0,0),1);
  assert(Math.abs(pValue(6,0)-.03125)<1e-12);
  assert.equal(exact(0,0),null);
  assert(Math.abs(exact(0,10)[1]-(1-.025**.1))<1e-10);
  assert.throws(()=>paired([[true,undefined]]));
  const same=paired(Array(48).fill([true,true]),true);
  assert.equal(same.p,1);assert.equal(same.discordant.ci,null);
  assert(same.ci[0]<0 && same.ci[1]>0);
  assert.equal(paired(Array(47).fill([true,false]),true).decision,'descriptive');
  assert.deepEqual(sensitivity([]).bounds,[-1,1]);
  assert.equal(describe([1,2,null]).total,null);
  assert.equal(describe(Array(9).fill(1)).ci,null);
  assert.deepEqual(describe(Array(10).fill(1)).ci,[1,1]);
});

const run=join(import.meta.dirname,'handoff/run.mjs');
test('both real routes refuse injected Point identities before looking up a CLI',()=>{
  for (const name of ['handoff','conflict']) {
    const r=spawnSync(process.execPath,[join(import.meta.dirname,name,'run.mjs'),'--formal','--real','--out','unused'],
      {env:{TRIFOLD_POINT_ID:'outer',PATH:'',TMPDIR:tmpdir()},encoding:'utf8'});
    assert.match(r.stderr,/forbidden inside a Point/);
  }
});

test('parallel questions keep frozen order and scores, and a pause keeps finished ones',t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'formal-lanes-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const drive=(out,...flags)=>execFileSync(process.execPath,[run,'--formal','--stub','--out',join(root,out),...flags],
    {env:{HOME:root,PATH:process.env.PATH,TMPDIR:tmpdir()},timeout:60000,stdio:'pipe'});
  const scores=out=>readBatch(join(root,out)).attempts.map(a=>a.phase==='conflict'?a.key:[a.key,a.void,
    JSON.stringify(scorePaths(a),(k,v)=>['runs','extra'].includes(k)?v?.length:v)]);
  drive('serial','--pause-after','16');
  drive('lanes','--pause-after','12');
  assert.throws(()=>drive('lanes','--resume','--lanes','3','--pause-after','16'),/frozen configuration drift/);
  drive('lanes','--resume','--lanes','3','--amend','--pause-after','14');
  const paused=readBatch(join(root,'lanes'));
  assert(paused.amended.after===12 && paused.pending.length>0 && paused.pending.every(a=>a.records.length));
  assert.throws(()=>drive('lanes','--resume','--lanes','2','--amend'),/too late to amend/);
  drive('lanes','--resume','--lanes','3','--pause-after','16');
  assert.deepEqual(scores('lanes'),scores('serial'));
});

test('sealed checkpoint resumes, raw evidence and public replays reject missing or swapped calls',t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'formal-check-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const out=join(root,'raw');
  const drive=(n,...flags)=>execFileSync(process.execPath,[run,'--formal','--stub','--out',out,'--pause-after',String(n),...flags],
    {env:{HOME:root,PATH:process.env.PATH,TMPDIR:tmpdir(),TRIFOLD_POINT_ID:'outer',TRIFOLD_DATA_DIR:'/dev/null',BENCH_MODE:'real'},timeout:30000});
  drive(1);
  const first=allCalls(readBatch(out).attempts)[0];
  drive(2,'--resume');
  const batch=readBatch(out);
  assert.equal(validate(batch).length,60);
  assert.equal(batch.attempts[0].records[0].calls[0].runId,first.runId);
  assert.equal(analyze(batch).primary,null);
  const id='formal/stub';
  const bad=spawnSync(process.execPath,[join(import.meta.dirname,'evidence/export.mjs'),'formal/../invalid'],{encoding:'utf8'});
  assert.equal(bad.status,1);
  assert.match(bad.stderr,/AssertionError/);
  const files=prepareFormal(out,id);
  publish(root,id,files);
  assert.equal(verifyFormal(readBundle(join(root,id)),id).calls,60);
  assert(![...files.values()].some(s=>s.includes(root)||s.includes(first.sessionId)||s.includes(first.model)));
  files.delete('analysis.json');assert.throws(()=>verifyFormal(files,id));
  const r=batch.attempts[0].records;
  [r[0],r[1]]=[r[1],r[0]];assert.throws(()=>validate(batch));
  [r[0],r[1]]=[r[1],r[0]];
  r[0].calls[0].raw=[];assert.throws(()=>validate(batch));
  writeFileSync(join(out,batch.attempts[0].key,first.step+'.txt'),'tamper');
  assert.throws(()=>readBatch(out));
});

// Optional full-batch assertions consume a completed run; never dispatch a real agent.
if (process.env.FORMAL_STUB_BATCH) test('full frozen batch, fault scope, exact tables and sanitized replay',()=>{
  const root=process.env.FORMAL_STUB_BATCH,batch=readBatch(root);
  assert(batch.config.stub && batch.complete && batch.debug.accepted);
  const report=analyze(batch);
  assert.equal(report.primary.n,96);
  assert.equal(report.sensitivity.m,1);
  assert.equal(report.moderation.length,2);
  assert.equal(report.mapping.length,97);
  assert.equal(report.mapping[1].original,report.mapping[0].trial);
  assert.equal(report.mapping[1].trial,trials[96]);
  assert.equal(report.budget.cumulative,142+report.calls);
  assert.equal(report.recheck.paired.n,11);
  assert.equal(report.noList.strong.vsQ.paired.n,22);
  assert.equal(report.noList.strong.empty.k,1);
  assert.equal(report.noList.weak.vsP.paired.n,24);
  assert.equal(report.tiers.claude.paired.n,24);
  assert.equal(report.tierDifference['strong-medium'].n,23);
  assert.equal(report.missingHosts.A.all.response.unknown.k,12);
  assert.equal(report.missingHosts.B.all.correct.k,12);
  assert.equal(report.fullCard.confirmed.paired.n,12);
  assert.equal(report.fullCard.protocol.spoiled.k,1);
  const x=report.tiers.strong.protocol;
  for (const k of ['none','offTarget','partial','all']) assert(x.miss[k].k>0);
  for (const k of ['copied','cut','protocol','wrongWithoutAsking','allAsked']) assert(x[k].k>0);
  for (const scene of ['paragraphs','overwrite']) assert.equal(report.parallel[scene].all.paired.n,9);
  const id='formal/stub';
  assert.deepEqual(JSON.parse(prepareFormal(root,id).get('analysis.json')),report);
});

test('a single enclosing fence is tolerated, text around it is not',()=>{
  const {facts}=solve(problem('screen',3,293).files),body=JSON.stringify(facts),fence='```';
  for (const s of [body,fence+'json\n'+body+'\n'+fence,fence+'\n'+JSON.stringify(facts,null,2)+'\n'+fence+'\n'])
    assert(grade(s,facts).strict);
  for (const s of ['Answer:\n'+fence+'json\n'+body+'\n'+fence,fence+'json\n'+body+'\n'+fence+'\nDone'])
    assert(!grade(s,facts).strict);
});
test('only an empty built-in resource listing is harmless',()=>{
  const item=text=>({type:'mcp_tool_call',server:'codex',tool:'list_mcp_resources',result:{content:[{type:'text',text}]}});
  assert(inert(item('{"resources":[]}')));
  assert(!inert(item('{"resources":[{"uri":"x"}]}')));
  assert(!inert({...item('{"resources":[]}'),tool:'read_mcp_resource'}));
  assert(!inert({type:'command_execution',command:'ls'}));
});

test('debug and original schedules, bounded strong-only replacements and excluded numbers',()=>{
  const plan=freeze(),all=[...plan.debug,...plan.planned];
  assert.deepEqual(budget(),{min:992,max:1512,reserves:72,previous:142,cap:1800});
  assert.equal(new Set(trials).size,108);
  assert(trials.every(n=>n>=401&&n<=460||n>=501&&n<=548));
  assert.equal(plan.debug.length,12);
  assert.equal(plan.planned.length,114);
  assert.equal(plan.reserves.length,12);
  assert.throws(()=>question('formal',466,3,0,'v2'));
  assert.throws(()=>problem('debug',3,263));
  const steps=all.flatMap(q=>q.steps);
  const min=steps.filter(s=>!s.request || s.kind==='final'&&s.group==='N');
  const count=ss=>ss.reduce((n,s)=>n+(s.kind==='pair'?2:1),0);
  assert.equal(count(steps),1512);
  assert.equal(count(min),980);
  assert.equal(steps.filter(s=>s.kind==='query').length,52);
  assert.equal(steps.filter(s=>s.kind==='recheck').length,12);
  assert.equal(steps.filter(s=>s.group==='B'&&s.kind==='fork').length,12);
  const past=[{...plan.planned[0],void:'moderation'}];
  for (const reserve of plan.reserves) {
    const next=nextQuestion(plan,past);
    assert.equal(next.trial,reserve.trial);
    assert.equal(next.steps.length,6);
    assert(next.steps.every(s=>s.tier==='strong'&&['P','Q'].includes(s.group)));
    past.push({...next,void:'service'});
  }
  assert.equal(nextQuestion(plan,past).slot,1);
  const smoke=freeze(undefined,true);
  assert.deepEqual([...new Set(smoke.planned.map(q=>q.trial))],[462,463,464]);
  assert.deepEqual(new Set(smoke.planned.flatMap(q=>q.steps.map(s=>s.kind))),new Set(steps.map(s=>s.kind)));
});

test('router knows only shape, preserves literal questions, rejects hidden duplicates and overflow',()=>{
  const ask=[{field:' arbitrary ',question:' a string with " and } '},{field:'two',question:'?'}];
  const msg={answer:{invented:null},ask},raw=JSON.stringify(msg);
  assert.deepEqual(request('```json\n'+raw+'\n```'),msg);
  assert.deepEqual(request(JSON.stringify({ask}),true),{ask});
  assert.equal(request(raw,true),null);
  assert.equal(request('{"answer":{},"ask":[]}').ask.length,0);
  for (const bad of ['text '+raw,raw+'!',raw.replace('"answer":','"answer":{},"answer":'),
      '{"answer":{"x":0,"\\u0078":1},"ask":[]}',raw.replace('"question":','"question":"x","question":'),
      ...[{...msg,extra:1},{answer:[],ask},{ask},{answer:{},ask:[ask[0],ask[0]]},
        {answer:{},ask:[{...ask[0],field:'  '}]},{answer:{},ask:[{...ask[0],extra:false}]},
        {answer:{},ask:[{field:'a',question:'😀'.repeat(990)}]},
        {answer:{},ask:Array.from({length:9},(_,i)=>({field:String(i),question:'x'}))}].map(JSON.stringify)])
    assert.equal(request(bad),null);
  const s=freeze().debug[0].steps.find(s=>s.id==='strong-Q-fork');
  const forwarded=instruction(s,{[s.request]:{message:msg}});
  assert.equal(forwarded.split('\n').at(-1),JSON.stringify(ask));
  assert(!forwarded.includes('invented'));
});

test('terminal provider diagnostics distinguish policy, status, refusal, timeout and recovered warning',()=>{
  const failed={type:'turn.failed',error:{message:'Invalid prompt: your prompt was flagged as potentially violating our usage policy.'}};
  const c={raw:[failed],clock:{code:1},runStatus:'failed',stderr:'',usage:{}};
  assert.equal(fromRaw(c).fault,'moderation');
  assert.deepEqual(fromRaw(c).terminal,{stream:'raw',index:0});
  assert.equal(fromRaw({...c,timeout:true}).fault,null);
  assert.equal(fromRaw({...c,runStatus:'done',clock:{code:0},raw:[failed,{type:'turn.completed'}]}).fault,null);
  assert.equal(fromRaw({...c,raw:[{type:'item.completed',item:{type:'agent_message',text:failed.error.message}}]}).fault,null);
  assert.deepEqual(diagnostics('we saw 503 entries at 429 and 401'),[]);
  assert.deepEqual(diagnostics('HTTP/1.1 503 Bad Gateway'),['service']);
  assert.deepEqual(diagnostics('{"status_code":502}'),['service']);
  assert.deepEqual(diagnostics('{"code":"content_filter"}'),['moderation']);
});

test('paired noninferiority, trial gates, missing original bounds and zero denominators',()=>{
  for (const [n,w,l,p] of [[96,0,4,.03132],[96,0,5,.07323],[48,0,1,.04033]])
    assert(Math.abs(noninferiority(n,w,l)-p)<.00001);
  assert.equal(noninferiority(0,0,0),null);
  assert.equal(decision([],0).trial,null);
  assert.equal(decision(Array(96).fill([false,false]),0).decision,'pause automation');
  const good=Array(96).fill([true,true]),primary=decision(good,0);
  assert(primary.trial && primary.noninferior);
  assert(!decision(good,1).trial);
  const alt=missingSensitivity(good.slice(1),0,primary);
  assert.deepEqual(alt.bounds,[-1/96,1/96]);
  assert(alt.sensitive && !alt.cases.onlyPSilent.trial);
});

test('smoke uses separate forks, exact L0 cards, scoped material, both merge scenarios and all tiers',t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'formal-smoke-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const out=join(root,'raw');
  execFileSync(process.execPath,[run,'--formal','--stub','--smoke','--out',out],{timeout:60000});
  const batch=readBatch(out),calls=validate(batch);
  assert.equal(calls.length,61);
  assert.equal(analyze(batch).primary,null);
  const find=k=>calls.find(c=>c.step==='strong-'+k);
  for (const k of ['Q','N','A','B','C']) assert.equal(find(k+'-fork').strategy,'fork_upstream');
  assert.equal(find('R-recheck').strategy,'fresh');
  assert.equal(find('Q-final').parents.length,2);
  const draft=find('Q-draft'),fork=find('Q-fork');
  assert.equal(fork.stdin.trimEnd().split('\n').at(-1),JSON.stringify(draft.message.ask));
  assert(!fork.stdin.includes('"answer"'));
  assert.equal(find('C-draft').parents[0],calls.find(c=>c.step==='strong-P-seed'&&c.goalId===find('C-draft').goalId).pointId);
  assert.equal(find('N-query').parents[0],find('Q-seed').pointId);
  assert.equal(find('N-query').parents.length,1);
  assert(!find('N-query').stdin.split('Upstream L0')[0].includes('bad_deploy_id'));
  assert.deepEqual(find('B-fork').observation.reads,['hosts.jsonl']);
  assert.deepEqual(find('A-seed').observation.reads,['deploys.jsonl','events.jsonl']);
  assert.deepEqual(find('A-fork').parents,find('B-fork').parents);
  assert.notEqual(find('A-fork').sessionId,find('B-fork').sessionId);
  assert.deepEqual(materials({kind:'fork',group:'N'}),[]);
  const final=find('Q-final'),stdin=final.stdin;
  final.stdin=stdin.replace('upstream | ','decision/inline | ');
  assert.throws(()=>validate(batch),/L0/);
  final.stdin=stdin;
  find('B-fork').materials['events.jsonl']='leak';
  assert.throws(()=>validate(batch));
});

test('debug failure finishes normally with every measured gate and no formal dispatch',t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'formal-debug-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const out=join(root,'raw');
  const log=execFileSync(process.execPath,[run,'--formal','--stub','--fail-debug','--out',out],{timeout:60000,encoding:'utf8'});
  const batch=readBatch(out);
  assert.match(log,/debug failed/);
  assert.deepEqual(batch.debug.tests.map(t=>t.actual),[12,12,0,12,0]);
  assert(batch.complete && !batch.debug.accepted && batch.attempts.length===12);
  assert.equal(analyze(batch).primary,null);
});

test('balance resets use the latest constrained window and only weekly Codex can consume credits',()=>{
  const windows=[{used:96,resetsAt:200},{used:100,resetsAt:300,weekly:true}];
  assert.equal(account(100,windows).until,300);
  assert.equal(account(100,windows,10).until,200);
  assert(enough(account(201,windows,10)));
  assert(!enough(account(201,windows)));
  assert(enough(account(301,windows)));
  assert.throws(()=>account(100,[]));
});

for (const [name,n] of [['standard',107],['smoke-1',35]]) {
  const dir=join(import.meta.dirname,'../runs/formal',name);
  if (existsSync(join(dir,'index.json'))) test('legacy replay is read only: '+name,()=>{
    const old=readBatch(dir);
    assert.equal(validate(old).length,n);
    if (name==='standard') {
      const blocked=allCalls(old.attempts.filter(a=>a.trial===287)).find(c=>c.runStatus==='failed');
      assert.equal(fromRaw(blocked).fault,'moderation');
    }
    const r=spawnSync(process.execPath,[run,'--formal','--stub','--resume','--out',dir],{encoding:'utf8'});
    assert.match(r.stderr,/legacy batch is read-only/);
    assert.equal(JSON.parse(prepareFormal(dir,'formal/'+name).get('analysis.json')).calls,n);
  });
}

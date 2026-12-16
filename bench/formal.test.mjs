import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { budget, choose, diagnostics, enough, providers, freeze, gate, nextQuestion, numbers, question, reason } from './plan.mjs';
import { allCalls, meter, readBatch, validate } from './replay.mjs';
import { analyze } from './analyze.mjs';
import { skip, inert } from './audit.mjs';
import { problem, solve } from './handoff/problem.mjs';
import { grade } from './handoff/score.mjs';
import { exact, paired, pValue, sensitivity, describe } from './stats.mjs';
import { prepareFormal,verifyFormal } from './evidence/formal.mjs';
import { publish,readBundle } from './evidence/export.mjs';

test('all planning envelopes, standard counts, disjoint seeds and ordering constraints',()=>{
  assert.deepEqual(budget(),{min:996,max:1476,cap:1640});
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
  assert.equal(gate(Array(1639),2),'cap');
  assert.equal(gate(Array(1639),1),null);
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
  assert.equal(validate(batch).length,12);
  assert.equal(batch.attempts[0].records[0].calls[0].runId,first.runId);
  assert.equal(analyze(batch).P1.final.decision,'descriptive');
  const id='formal/stub';
  const bad=spawnSync(process.execPath,[join(import.meta.dirname,'evidence/export.mjs'),'formal/../invalid'],{encoding:'utf8'});
  assert.equal(bad.status,1);
  assert.match(bad.stderr,/AssertionError/);
  const files=prepareFormal(out,id);
  publish(root,id,files);
  assert.equal(verifyFormal(readBundle(join(root,id)),id).calls,12);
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
if (process.env.FORMAL_STUB_BATCH) test('full rehearsal covers shared reads, repairs, masking, failures and all analysis tables',()=>{
  const batch=readBatch(process.env.FORMAL_STUB_BATCH);
  assert(batch.config.stub && batch.complete);
  const report=analyze(batch);
  assert.equal(report.P1.final.n,48);
  assert.equal(report.P3.transfer['SS-SW'].paired.n,48);
  assert.equal(report.P3.common.medium.paired.n,24);
  assert.equal(report.P2.claude.arms.A.pass.n,24);
  assert.equal(report.controlled.all.final.n,12);
  assert(report.controlled.all.masked.k<12);
  assert.equal(report.ordinary.forkVsPlain.paired.n,12);
  for (const g of ['B','K']) assert(report.P2.strong.rescue[g].rescued.k>0);
  assert(report.agreement.sameWrong>0);
  for (const scene of ['paragraphs','overwrite']) assert.equal(report.parallel[scene].all.paired.n,9);
  for (const r of report.rows) {
    const {K,A,B,C}=r.groups.strong;
    for (const [first,last] of [[K,A],[B,C]]) {
      assert.deepEqual(first.runs,last.runs.slice(0,2));
      assert.equal(last.runs.length,first.trigger?4:2);
    }
    assert.equal(K.runs[0],r.cross.strong.runs[0]);
    assert.notEqual(K.runs[1],r.cross.strong.runs[1]);
  }
  const a=batch.attempts[24], calls=allCalls([a]);
  const seed=calls.find(c=>c.step==='strong-K-seed');
  const first=calls.find(c=>c.step==='strong-K-first');
  const cross=calls.find(c=>c.step==='strong-K-cross');
  const original=first.stdin;
  first.stdin=first.stdin.replace('upstream | ','decision/inline | ');
  assert.throws(()=>validate(batch),/L0/);
  first.stdin=original;
  seed.summary+=' changed';assert.throws(()=>validate(batch));seed.summary=seed.summary.slice(0,-8);
  cross.raw[0].thread_id=seed.sessionId;
  assert.throws(()=>validate(batch));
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

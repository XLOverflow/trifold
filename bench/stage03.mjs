#!/usr/bin/env node
// Report for plan step 0.3. Recomputes everything from the sealed batch: node bench/stage03.mjs BATCH... [--earlier BATCH]
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { hash } from './handoff/problem.mjs';
import { readBatch, validate, scorePaths, allCalls } from './replay.mjs';
import { acceptance } from './conflict/score.mjs';
import { conflictProblem } from './conflict/problem.mjs';
import { tiers } from './plan.mjs';

const groups=['P','Q','N','P-cross','Q-cross'];
function load(dir) {
  const batch=readBatch(dir);
  validate(batch);
  const rows=batch.attempts.filter(a=>a.phase==='formal').map(scorePaths);
  return {batch,rows:new Map(rows.map(r=>[r.trial,r.groups]))};
}
// Moderation is neither right nor wrong. Every other failure counts as a miss.
function tally(rows,trials,tier,group) {
  const list=trials.map(t=>rows.get(t)?.[tier]?.[group]).filter(Boolean);
  const valid=list.filter(x=>x.fault!=='moderation');
  const count=f=>valid.filter(f).length;
  return {n:list.length,blocked:list.length-valid.length,valid:valid.length,pass:count(x=>x.pass),
    silent:count(x=>x.silent),fault:count(x=>x.fault),cut:count(x=>x.cut.length)};
}
const args=process.argv.slice(2),at=args.indexOf('--earlier');
const earlier=at<0?null:args.splice(at,2)[1];
assert(args.length,'node bench/stage03.mjs BATCH... [--earlier BATCH]');
const old=earlier?load(earlier):null,parts=args.map(load),now={rows:new Map(),attempts:[]};
for (const {batch,rows} of parts) {
  assert.match(batch.config.stage,/^0\.3[ab]?$/);
  for (const k of ['commit','stub','models','versions']) assert.deepEqual(batch.config[k],parts[0].batch.config[k],'parts differ in '+k);
  now.attempts.push(...batch.attempts);
  for (const [trial,groups] of rows) {
    const all=now.rows.get(trial)??{};
    for (const [tier,g] of Object.entries(groups)) {
      assert(!all[tier],'tier measured twice');
      all[tier]=g;
    }
    now.rows.set(trial,all);
  }
}
const trials=[...now.rows.keys()];
const cells=[];
for (const tier of tiers) for (const group of groups) {
  const cell=tally(now.rows,trials,tier,group);
  if (!cell.n) continue;
  // Same questions only, and only the ones valid in both runs.
  const before=old && tally(old.rows,trials,tier,group);
  const both=old?trials.map(t=>[old.rows.get(t)?.[tier]?.[group],now.rows.get(t)[tier]?.[group]])
    .filter(p=>p.every(x=>x && x.fault!=='moderation')):[];
  cells.push({tier,group,...cell,...(before?.n?{earlier:before,
    repeat:{n:both.length,same:both.filter(([a,b])=>a.pass===b.pass).length,better:both.filter(([a,b])=>!a.pass&&b.pass).length,worse:both.filter(([a,b])=>a.pass&&!b.pass).length}}:{})});
}
const cell=(t,g)=>cells.find(c=>c.tier===t&&c.group===g);
const rate=c=>c.pass/c.valid;
// Paired: a question counts only if neither side was blocked.
const lead=(t,a,b)=>trials.map(x=>now.rows.get(x)[t]).filter(g=>g && [a,b].every(k=>g[k].fault!=='moderation'))
  .reduce((n,g)=>n+Number(g[a].pass)-Number(g[b].pass),0);
const has=(...t)=>t.every(x=>cell(x,'P')?.n===24);
const verdicts=[
  ['强档事先说清，没被拦下的题至少对 95%',has('strong')&&rate(cell('strong','P')),has('strong')&&rate(cell('strong','P'))>=.95,has('strong')],
  ['一直没给清单，强档和弱档都至少少对 3 题',['strong','weak'].map(t=>lead(t,'P','N')),['strong','weak'].every(t=>lead(t,'P','N')>=3),has('strong','weak')],
  ['弱档和 Claude，缺了再问不比事先说清好',['weak','claude'].map(t=>lead(t,'Q','P')),['weak','claude'].every(t=>lead(t,'Q','P')<=0),has('weak','claude')],
].map(([claim,value,ok,ready])=>({claim,value,result:!ready?'数据不全':ok?'复现':'没复现'}));
const conflict={};
for (const a of now.attempts.filter(a=>a.phase==='conflict')) {
  const material=conflictProblem(a.trial,a.slot);
  for (const r of a.records) {
    const x=acceptance(material,r);
    const row=(conflict[[a.pairing,material.scene,r.step].join('/')]??={n:0,pass:0,lost:0,conflicts:0,overlapped:0,warned:0,complete:0});
    row.n++;row.pass+=x.pass;row.lost+=!!x.lost.length;row.conflicts+=!!x.conflicts;row.overlapped+=x.overlapMs>0;row.warned+=x.warned;row.complete+=x.complete;
  }
}
const calls=allCalls(now.attempts),usage={};
for (const c of calls) {
  const u=usage[c.tier]??={calls:0,failed:0,input:0,cached:0,output:0,seconds:[]};
  u.calls++;u.failed+=c.runStatus!=='done';u.input+=c.usage.inputTokens??0;u.cached+=c.usage.cachedInputTokens??0;u.output+=c.usage.outputTokens??0;
  if (Number.isFinite(c.clock.endMs)) u.seconds.push((c.clock.endMs-c.clock.startMs)/1000);
}
for (const u of Object.values(usage)) u.seconds=u.seconds.sort((a,b)=>a-b)[u.seconds.length>>1]??null;
const faults={};
for (const c of calls) if (c.observation.fault) {const k=c.tier+'/'+c.observation.fault;faults[k]=(faults[k]??0)+1;}
console.log(JSON.stringify({complete:parts.every(p=>p.batch.complete),stub:parts[0].batch.config.stub,subject:parts[0].batch.config.commit,questions:trials.length,calls:calls.length,
  raw:args.map(d=>({batch:basename(d),indexSha256:hash(readFileSync(join(d,'index.json')))})),
  verdicts,cells,conflict,usage,faults,perQuestion:Object.fromEntries(trials.map(t=>[t,Object.fromEntries(Object.entries(now.rows.get(t)).map(([tier,g])=>
    [tier,Object.fromEntries(Object.entries(g).map(([k,x])=>[k,x.fault??(x.pass?'pass':x.silent?'silent':'miss')]))]))]))},null,1));

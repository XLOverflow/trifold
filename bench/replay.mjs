import assert from 'node:assert/strict';
import { readFileSync, readdirSync, lstatSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { calibration, choose, confirm, freeze, gate, nextQuestion, standard, enough, providers } from './plan.mjs';
import { validateStep, skip, done, resume, prefix } from './audit.mjs';
import { hash, problem, solve } from './handoff/problem.mjs';
import { grade } from './handoff/score.mjs';
import { conflictProblem } from './conflict/problem.mjs';

export const encode=x=>JSON.stringify(x)+'\n';
export const load=file=>JSON.parse(readFileSync(file,'utf8'));
export const allCalls=attempts=>attempts.flatMap(a=>a.records.flatMap(r=>r.calls));
export function hashes(dir) {
  const result={};
  for (const name of readdirSync(dir,{recursive:true}).sort()) {
    const file=join(dir,name),stat=lstatSync(file);
    if (stat.isDirectory()) continue;
    assert(stat.isFile());
    result[name]=hash(readFileSync(file));
  }
  return result;
}
export function readBatch(out) {
  assert(lstatSync(join(out,'index.json')).isFile());
  const batch=load(join(out,'index.json'));
  for (const phase of ['screen','confirm','formal','conflict']) {
    const dir=join(out,phase);
    if (!existsSync(dir)) continue;
    assert(lstatSync(dir).isDirectory());
    const sealed=batch.attempts.filter(a=>a.phase===phase).map(a=>String(a.trial)).sort();
    assert.deepEqual(readdirSync(dir).sort(),sealed,'unsealed or missing attempt, inspect before resuming');
  }
  for (const a of batch.attempts) {
    assert.match(a.key,/^(screen|confirm|formal|conflict)\/\d+$/);
    const dir=join(out,a.key);
    assert(lstatSync(dir).isDirectory() && lstatSync(join(out,a.phase)).isDirectory());
    assert.deepEqual(hashes(dir),a.hashes,a.key+' evidence');
    a.records=a.steps.map(id=>{
      assert.match(id,/^[a-zA-Z-]+$/);
      const r=load(join(dir,id+'.step.json'));
      for (const c of r.calls) {
        assert.match(c.pointId,/^p_[a-f0-9]+$/);
        const base=a.phase==='conflict'?join(dir,id,c.pointId):join(dir,id);
        assert.equal(c.stdin,readFileSync(base+'.txt','utf8'));
        assert.equal(c.stderr,readFileSync(base+'.stderr','utf8'));
        assert.deepEqual(c.raw,readFileSync(base+'.jsonl','utf8').split('\n').filter(Boolean).map(line=>{
          try { return JSON.parse(line); } catch { return {type:'unparsed',line}; }
        }));
        if (c.clock.startMs!==null) assert.deepEqual(c.clock,load(base+'.json'));
        if (a.phase!=='conflict') assert.deepEqual(c.args,load(base+'.args.json'));
      }
      return r;
    });
  }
  return batch;
}
export function meter(calls,config) {
  assert.equal(calls.length,36);
  assert(calls.every(c=>!c.timeout&&Number.isFinite(c.usage.inputTokens)&&Number.isFinite(c.usage.outputTokens)&&Number.isFinite(c.usage.durationMs)),'incomplete meter');
  const p90=xs=>xs.sort((a,b)=>a-b)[Math.ceil(.9*xs.length)-1];
  const seconds=p90(calls.map(c=>c.usage.durationMs))/1000;
  return {seconds,tokens:p90(calls.map(c=>c.usage.inputTokens+c.usage.outputTokens)),
    timeout:Math.max(240,Math.ceil(3*seconds)),parallel:Math.max(240,Math.ceil(3*Math.max(seconds,config.pairSeconds))),
    remainingHours:(1308*seconds+72*config.pairSeconds+224*config.claudeSeconds)/3600};
}
export function counts(items) {
  const rows=[];
  for (const [level,group] of Map.groupBy(items,a=>a.level)) {
    const row={level,n:group.length,B:0,K:0,solo:0};
    for (const a of group) {
      const facts=solve(problem(a.phase,a.level,a.trial).files).facts;
      for (const entry of a.records) {
        const c=entry.calls[0];
        if (entry.step.endsWith('-first') && done(c) && grade(c.summary,facts).strict) row[entry.step.split('-')[1]]++;
      }
    }
    rows.push(row);
  }
  return rows;
}
export function selection(attempts) {
  const screen=counts(attempts.filter(a=>a.phase==='screen'));
  const level=choose(screen);
  const check=counts(attempts.filter(a=>a.phase==='confirm'))[0]??null;
  const candidate=screen.find(r=>r.level===level);
  const total=check&&candidate?candidate.B+candidate.K+check.B+check.K:null;
  return {screen,level,check,total,accepted:check?.n===6&&total>=6&&total<=20};
}
export function next(batch) {
  const {attempts}=batch;
  if (attempts.some(a=>a.void && ['screen','confirm'].includes(a.phase))) throw Error('calibration void');
  if (attempts.length<18) return calibration[attempts.length];
  const pick=selection(attempts.slice(0,24));
  assert(pick.level,'no calibration candidate');
  if (attempts.length<24) return confirm(pick.level)[attempts.length-18];
  assert(pick.accepted,'confirmation failed');
  assert.deepEqual(batch.plan,freeze(pick.level),'frozen plan mismatch');
  return nextQuestion(batch.plan,attempts.slice(24));
}
export function validate(batch) {
  const seen=new Set(),sessions=new Map(),seeds=new Set(),calls=[],past=[];
  const {config}=batch;
  assert.deepEqual(config.screen,calibration);
  assert.deepEqual(config.standard,standard);
  for (const tier of ['weak','medium','strong','claude']) {
    const p=config.proof[tier];
    assert(p.high===true && p.model===config.models[tier] && p.version===config.versions[tier==='claude'?'claude':'codex']);
    if (!config.stub) assert(p.sentinel==='denied' && p.control==='readable' && p.toolsOff===true && p.isolated===true && /^[a-f0-9]{64}$/.test(p.traceSha256));
  }
  assert.equal(config.cap,1640);
  assert.equal(config.claudeUsdLimit,null);
  assert.equal(config.commit,'57adb8f');
  for (const a of batch.attempts) {
    const q=next({...batch,attempts:past});
    assert(q);
    assert.deepEqual(a.steps,a.records.map(r=>r.step));
    assert.equal(a.timeout,past.length<6?600:q.phase==='conflict'?batch.meter.parallel:batch.meter.timeout);
    for (const h of providers(q)) {
      assert.equal(!!a.before[h]?.simulated,config.stub);
      assert(enough(a.before[h]));
    }
    for (const k of ['key','phase','slot','trial','level','digest']) assert.equal(a[k],q[k],k);
    const prior={};
    let fault=null;
    for (const [i,r] of a.records.entries()) {
      const s=q.steps[i],pair=s.kind==='pair';
      assert.equal(s.id,r.step);
      assert.equal(fault,null);
      assert.equal(gate(calls,pair?2:1),null);
      const why=skip(s,prior);
      assert.equal(r.skip??null,why);
      assert.equal(r.calls.length,why?0:pair?2:1,'missing calls');
      if (why) continue;
      if (pair) {
        const m=conflictProblem(q.trial,q.slot);
        assert.equal(r.calls.map(c=>c.role).join(''),s.order);
        assert.equal(!!r.merge,s.id==='worktree');
        assert.deepEqual(r.snapshots[0].roots,s.id==='shared'?[m.files]:[m.files,m.files]);
        assert.equal(r.calls[0].clock.cwd===r.calls[1].clock.cwd,s.id==='shared');
        for (const c of r.calls) assert(c.stdin.includes('Increment '+m.targets[c.role==='A'?0:1]+' in pools.json.'));
      }
      for (const c of r.calls) {
        assert(!seen.has(c.runId),'duplicate run');
        seen.add(c.runId);
        assert.equal(c.model,config.models[c.tier]);
        assert.equal(c.harness,c.tier==='claude'?'claude':'codex');
        assert.equal(c.version,config.versions[c.harness]);
        validateStep(c,s,prior,config.stub);
        if (s.kind==='seed') {
          assert(!seeds.has(c.goalId) && !seeds.has(c.clock.cwd),'investigation reuse');
          seeds.add(c.goalId);seeds.add(c.clock.cwd);
        }
        if (!pair && s.kind!=='seed') assert.equal(c.goalId,prior[prefix(s)+'seed'].goalId);
        if (c.sessionId) {
          const owner=sessions.get(c.sessionId);
          if (owner) assert(owner===c.goalId && (resume(s)||c.observation.fault==='wrong session'),'reused thread');
          sessions.set(c.sessionId,c.goalId);
        }
        fault??=c.observation.fault;
        calls.push(c);
        prior[s.id]=c;
      }
    }
    assert.equal(a.void,fault);
    assert(fault||a.records.length===q.steps.length,'incomplete attempt');
    past.push(a);
  }
  if (calls.length>=36 && !past.slice(0,6).some(a=>a.void)) {
    assert.deepEqual(batch.meter,meter(calls.slice(0,36),config));
    if (!config.stub) assert(batch.afterMeter.remaining>=0 && batch.afterMeter.precision>0);
  }
  if (batch.complete) {
    assert.equal(next(batch),undefined);
    assert(batch.ended>=batch.started);
  }
  return calls;
}

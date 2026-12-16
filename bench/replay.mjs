import assert from 'node:assert/strict';
import { readFileSync, readdirSync, lstatSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { calibration, choose, confirm, freeze, gate, nextQuestion, standard, enough, providers, budget, question } from './plan.mjs';
import { validateStep, skip, done, resume, prefix, materials, receivedCards, effective } from './audit.mjs';
import { hash, problem, solve } from './handoff/problem.mjs';
import { keys } from './handoff/check.mjs';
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
  // Parallel questions may finish before an earlier one. They are sealed but not yet in order.
  const all=[...batch.attempts,...(batch.pending??[])];
  for (const phase of ['debug','screen','confirm','formal','conflict']) {
    const dir=join(out,phase);
    if (!existsSync(dir)) continue;
    assert(lstatSync(dir).isDirectory());
    const sealed=all.filter(a=>a.phase===phase).map(a=>String(a.trial)).sort();
    assert.deepEqual(readdirSync(dir).sort(),sealed,'unsealed or missing attempt, inspect before resuming');
  }
  for (const a of all) {
    assert.match(a.key,/^(debug|screen|confirm|formal|conflict)\/\d+$/);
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
  if (config.design===2) {
    const times=calls.map(c=>Number.isFinite(c.clock.startMs)&&Number.isFinite(c.clock.endMs)?
      (c.clock.endMs-c.clock.startMs)/1000:c.usage.durationMs/1000).filter(Number.isFinite).sort((a,b)=>a-b);
    const seconds=times[Math.ceil(.9*times.length)-1]??null;
    const forecast={};
    for (const h of ['codex','claude']) {
      const groups=h==='codex'?[312,588,216]:[48,72,24];
      forecast[h]=groups.map((count,i)=>{
        const rows=calls.filter(c=>c.harness===h && (c.role==='seed'?0:c.role==='fork'?2:1)===i);
        const avg=xs=>xs.length?xs.reduce((a,b)=>a+b,0)/xs.length:null;
        const tokens=avg(rows.map(c=>c.usage.inputTokens+c.usage.outputTokens).filter(Number.isFinite));
        const seconds=avg(rows.filter(c=>Number.isFinite(c.clock.endMs)).map(c=>(c.clock.endMs-c.clock.startMs)/1000));
        return {role:['investigation','answer','memory'][i],count,n:rows.length,tokens,seconds};
      });
    }
    const projected=key=>Object.values(forecast).flat().reduce((sum,row)=>
      sum===null||row[key]===null?null:sum+row.count*row[key],0);
    return {remaining:{handoffTokens:projected('tokens'),handoffSeconds:projected('seconds'),parallelPairs:36,parallelSeconds:36*config.pairSeconds},
      seconds,measured:times.length,timeout:seconds===null?600:Math.max(240,Math.ceil(3*seconds)),
      parallel:Math.max(240,Math.ceil(3*Math.max(seconds??200,config.pairSeconds))),forecast};
  }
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
export function debugResult(attempts) {
  const debug=attempts.filter(a=>a.phase==='debug');
  const rows=debug.map(a=>scorePaths(a).groups.strong);
  const tests=[
    ['P final',rows.filter(x=>x.P.pass).length,'>=',10],
    ['Q draft',rows.filter(x=>x.Q.draftPass).length,'<=',6],
    ['Q requests',rows.filter(x=>x.Q.asked).length,'>=',6],
    ['Q final',rows.filter(x=>x.Q.pass).length,'>=',3],
    ['Q cut',rows.filter(x=>x.Q.cut.length).length,'<=',2]
  ].map(([name,actual,op,limit])=>({name,actual,op,limit,pass:op==='>='?actual>=limit:actual<=limit}));
  // A provider content stop already counts as a miss in every test above. It is not a script fault.
  const faults=allCalls(debug).filter(c=>c.observation.fault && c.observation.fault!=='moderation' || c.role==='query'&&!c.message)
    .map(c=>[c.step,c.runId,c.observation.fault??'N protocol']);
  return {n:rows.length,tests,faults,accepted:rows.length===12 && !faults.length && tests.every(t=>t.pass)};
}
export function next(batch) {
  const {attempts}=batch;
  if (batch.config.design===2) {
    if (batch.config.smoke||batch.config.stage) return batch.plan.planned[attempts.length];
    if (attempts.length<12) return batch.plan.debug[attempts.length];
    if (!batch.debug?.accepted) return;
    return nextQuestion(batch.plan,attempts.slice(12));
  }
  if (batch.attempts[0]?.key==='formal/466' || batch.legacySmoke)
    return [question('formal',466,3,0),question('conflict',465,3,0),question('conflict',461,3,1)][attempts.length];
  if (attempts.some(a=>a.void && ['screen','confirm'].includes(a.phase))) return undefined;
  if (attempts.length<18) return calibration[attempts.length];
  const pick=selection(attempts.slice(0,24));
  if (!pick.level) return;
  if (attempts.length<24) return confirm(pick.level)[attempts.length-18];
  if (!pick.accepted) return;
  assert.deepEqual(batch.plan,freeze(pick.level),'frozen plan mismatch');
  return nextQuestion(batch.plan,attempts.slice(24));
}
export function validate(batch) {
  const seen=new Set(),sessions=new Map(),seeds=new Set(),calls=[],past=[];
  const {config}=batch;
  const modern=config.design===2,legacySmoke=!modern && batch.attempts[0]?.key==='formal/466';
  if (modern) {
    assert.equal(typeof config.smoke,'boolean');
    assert.deepEqual(batch.plan,freeze(undefined,config.smoke,config.stage),'frozen plan mismatch');
    if (config.subject!==undefined) {
      assert(['main','after'].includes(config.subject),'invalid subject');
      assert.match(config.planSha256,/^[a-f0-9]{64}$/);
      assert.match(config.snapshot,/^[a-f0-9]{64}$/);
      assert(Number.isSafeInteger(config.cap)&&config.cap>0,'invalid batch cap');
      assert.equal(config.previous,0);
    } else {
      assert.equal(config.previous,config.smoke?0:budget().previous);
      assert.equal(config.cap,budget().cap);
    }
  } else {
    assert.deepEqual(config.screen,calibration);
    assert.deepEqual(config.standard,standard);
    assert.equal(config.cap,1640);
  }
  for (const tier of ['weak','medium','strong','claude']) {
    const p=config.proof[tier];
    assert(p.high===true && p.model===config.models[tier] && p.version===config.versions[tier==='claude'?'claude':'codex']);
    if (!config.stub) assert(p.sentinel==='denied' && p.control==='readable' && p.toolsOff===true && p.isolated===true && /^[a-f0-9]{64}$/.test(p.traceSha256));
  }
  assert.equal(config.claudeUsdLimit,null);
  if (modern && config.subject==='after') assert.match(config.commit,/^[a-f0-9]{7,40}$/);
  else assert.equal(config.commit,'57adb8f');
  for (const a of batch.attempts) {
    const q=next({...batch,legacySmoke,attempts:past});
    assert(q);
    assert.deepEqual(a.steps,a.records.map(r=>r.step));
    if (modern) {
      assert.equal(a.design,q.design);
      assert.deepEqual(a.redraws,q.redraws);
      assert.equal(a.draw,q.draw);
    }
    const files=modern&&q.phase!=='conflict'?problem(q.phase,q.level,q.trial,true).files:null;
    assert.equal(a.timeout,(modern?q.phase==='debug'||config.smoke||config.stage:past.length<6)?600:q.phase==='conflict'?batch.meter.parallel:batch.meter.timeout);
    for (const h of providers(q)) {
      assert.equal(!!a.before[h]?.simulated,config.stub);
      assert(enough(a.before[h]));
    }
    for (const k of ['key','phase','slot','trial','level','digest']) assert.equal(a[k],q[k],k);
    const prior={};
    let fault=null;
    for (const [i,r] of a.records.entries()) {
      const s=modern?effective(q.steps[i],prior):q.steps[i],pair=s.kind==='pair';
      assert.equal(s.id,r.step);
      if (!modern) assert.equal(fault,null);
      const why=skip(s,prior);
      assert.equal(r.skip??null,why);
      assert.equal(r.calls.length,why?0:pair?2:1,'missing calls');
      if (why) continue;
      assert.equal(gate(calls,pair?2:1,config),null);
      if (pair) {
        const m=conflictProblem(q.trial,q.slot);
        assert.equal(r.calls.map(c=>c.role).join(''),s.order);
        assert.equal(!!r.merge,s.id==='worktree');
        assert.deepEqual(r.snapshots[0].roots.map(x=>({...x})),s.id==='shared'?[m.files]:[m.files,m.files]);
        assert.equal(r.calls[0].clock.cwd===r.calls[1].clock.cwd,s.id==='shared');
        for (const c of r.calls) assert(c.stdin.includes('Increment '+m.targets[c.role==='A'?0:1]+' in pools.json.'));
      }
      for (const c of r.calls) {
        assert(!seen.has(c.runId),'duplicate run');
        seen.add(c.runId);
        assert.equal(c.model,config.models[c.tier]);
        assert.equal(c.harness,c.tier==='claude'?'claude':'codex');
        assert.equal(c.version,config.versions[c.harness]);
        if (modern) {
          assert.equal(c.design,q.design);
          assert(!c.processResidual,'residual process');
          if (!pair) assert.deepEqual(c.materials,Object.fromEntries(materials(s).map(f=>[f,hash(files[f])])));
        }
        validateStep(c,s,prior,config.stub,modern && !!c.sessionId && sessions.has(c.sessionId),config.scripts?.['handoff/problem.mjs']);
        if (s.kind==='seed') {
          assert(!seeds.has(c.goalId) && !seeds.has(c.clock.cwd),'investigation reuse');
          seeds.add(c.goalId);seeds.add(c.clock.cwd);
        }
        if (!pair && s.kind!=='seed') assert.equal(c.goalId,prior[s.seedId??prefix(s)+'seed'].goalId);
        if (c.sessionId) {
          const owner=sessions.get(c.sessionId);
          if (owner) assert(owner===c.goalId && (resume(s)||c.observation.fault==='wrong session'),'reused thread');
          sessions.set(c.sessionId,c.goalId);
        }
        if (!modern || q.phase==='debug' || q.phase==='formal' && s.tier==='strong' && ['P','Q'].includes(s.group)) fault??=c.observation.fault;
        calls.push(c);
        prior[s.id]=c;
      }
    }
    assert.equal(a.void,fault);
    assert(!modern&&fault||a.records.length===q.steps.length,'incomplete attempt');
    past.push(a);
  }
  if (modern && !config.smoke && !config.stage && past.length>=12) {
    assert.deepEqual(batch.debug,debugResult(past));
    if (batch.complete) assert.equal(batch.stop??null,batch.debug.accepted?null:'debug failed');
    assert.deepEqual(batch.meter,meter(allCalls(past.slice(0,12)),config));
  }
  if (!modern && calls.length>=36 && !past.slice(0,6).some(a=>a.void)) {
    assert.deepEqual(batch.meter,meter(calls.slice(0,36),config));
    if (!config.stub) assert(batch.afterMeter.remaining>=0 && batch.afterMeter.precision>0);
  }
  if (batch.complete) {
    assert.equal(next(batch),undefined);
    assert(!batch.pending?.length,'uncommitted question');
    assert(batch.ended>=batch.started);
  }
  return calls;
}

const token=(text,v)=>new RegExp('(?<![\\w-])'+RegExp.escape(v)+'(?![\\w-])').test(text);
const seven=(g,facts)=>keys.every(k=>k==='canary_port'||g.valid[k]===facts[k]);
export function scorePaths(a) {
  const {facts}=solve(problem(a.phase,a.level,a.trial).files);
  const steps=Object.fromEntries(a.records.map(r=>[r.step,r.calls[0]]));
  const groups={};
  for (const name of Object.keys(steps).filter(k=>/-(final|cross)$/.test(k))) {
    const [tier,g,role]=name.split('-'),cross=role==='cross';
    const get=(group,role)=>steps[tier+'-'+group+'-'+role];
    const seed=get(({C:'P',N:'Q',R:'Q',B:'A'})[g]??g,'seed');
    const draft=get(({R:'Q',B:'A'})[g]??g,g==='N'?'query':'draft');
    const reply=get(g,g==='R'?'recheck':'fork'), final=steps[name];
    const msg=draft?.message, ask=msg?.ask, asked=!!ask?.length, names=ask?.map(x=>x.field)??[];
    const direct=g==='P', query=g==='N', useDraft=!cross && !query && ask?.length===0;
    const path=[seed,draft,reply,final].filter(Boolean);
    const fault=path.find(c=>c.observation.fault)?.observation.fault??null;
    const complete=!fault && done(seed) && (direct || done(draft)&&!!msg&&(!asked||done(reply))) && (useDraft||done(final));
    const first=grade(JSON.stringify(msg?.answer??null),facts);
    const last=useDraft?first:grade(final?.summary??'',facts);
    const card=receivedCards(draft??final).find(x=>x.id===seed?.pointId)?.body??'';
    const full=(reply?.summary??'').replace(/\s+/g,' ').trim();
    const sent=receivedCards(final).find(x=>x.id===reply?.pointId)?.body??'';
    const wrong=keys.filter(k=>first.valid[k]!==facts[k]);
    const hit=wrong.filter(k=>names.includes(k));
    const parsed=!!msg && !query;
    const fields=Object.fromEntries(keys.map(k=>[k,{original:token(card,facts[k]),full:token(full,facts[k]),
      delivered:token(sent,facts[k]),correct:complete&&last.valid[k]===facts[k]}]));
    const shortened=keys.filter(k=>k.endsWith('_id') && !fields[k].original).flatMap(k=>
      [...card.matchAll(/(?<![\w-])(?:dep|lk)-[0-9a-f]+(?![\w-])/g)].filter(m=>facts[k].startsWith(m[0])&&m[0]!==facts[k]).map(m=>[k,m[0]]));
    const portLines=(reply?.summary??'').split(/\r?\n/).filter(x=>/^\s*canary_port\s*=/.test(x));
    const port=portLines.length===1?portLines[0].split('=').slice(1).join('=').trim():'';
    const branch={fault,complete,pass:complete&&last.strict,silent:complete&&last.silent,done:done(useDraft?draft:final),
      runs:path.map(c=>c.runId),extra:[reply,final].filter(c=>asked&&c).map(c=>c.runId),
      problems:last.problems,wrong:last.wrong,fields,fullCard:keys.every(k=>fields[k].original),
      protocol:done(draft)&&!msg,asked,emptyAsk:ask?.length===0,questions:names.length,
      allAsked:!query&&keys.every(k=>names.includes(k)),parsed,draftPass:parsed&&done(draft)&&first.strict,
      miss:!parsed||first.strict?null:!wrong.length?'structure':!asked?'none':!hit.length?'offTarget':hit.length<wrong.length?'partial':'all',
      prefix:parsed&&shortened.length>0,copied:parsed&&shortened.some(([k,v])=>msg.answer[k]===v&&!names.includes(k)),
      replyObserved:asked&&done(reply)&&!!full,
      cut:keys.filter(k=>final&&names.includes(k)&&fields[k].full&&!fields[k].delivered),
      port:{asked:names.includes('canary_port'),unaskedValue:parsed&&!names.includes('canary_port')&&msg.answer.canary_port!=null,
        response:port==='UNKNOWN'?'unknown':/^\d+$/.test(port)?port===facts.canary_port?'correct':'incorrect':'other',
        delivered:fields.canary_port.delivered,correct:fields.canary_port.correct,
        seven:complete&&seven(last,facts),damaged:parsed&&seven(first,facts)&&!(complete&&seven(last,facts))}};
    (groups[tier]??={})[cross?g+'-cross':g]=branch;
  }
  return {trial:a.trial,slot:a.slot,design:a.design,groups};
}

if (import.meta.main) {
  const { test } = await import('node:test');
  test('score the seed and reply delivered to their respective readers, even when card limits change',()=>{
    const {facts}=solve(problem('formal',3,462).files);
    const value='canary_port='+facts.canary_port;
    const record=(role,data)=>({step:'strong-Q-'+role,calls:[{status:'done',runStatus:'done',observation:{},...data}]});
    for (const delivered of [false,true]) {
      const body=delivered?'notes | '+value:'notes…';
      const records=[
        record('seed',{pointId:'p_a',summary:'x'.repeat(410)+' '+value}),
        record('draft',{stdin:'upstream | p_a | Investigate | '+body,message:{answer:{},ask:[{field:'canary_port'}]}}),
        record('fork',{pointId:'p_b',summary:value}),
        record('final',{stdin:'upstream | p_b | Remediate | '+body+'\nupstream | p_a | Investigate | '+value,
          summary:JSON.stringify(facts)}),
      ];
      const q=scorePaths({phase:'formal',level:3,trial:462,records}).groups.strong.Q;
      assert.equal(q.fields.canary_port.original,delivered);
      assert.equal(q.fields.canary_port.delivered,delivered);
      assert.deepEqual(q.cut,delivered?[]:['canary_port']);
    }
  });
}

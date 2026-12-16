import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { scorePaths,allCalls,readBatch,validate,selection } from './replay.mjs';
import { done } from './audit.mjs';
import { grade,cardValues,compare,origin } from './handoff/score.mjs';
import { inspect,keys } from './handoff/check.mjs';
import { problem,solve,l0,mask } from './handoff/problem.mjs';
import { conflictProblem } from './conflict/problem.mjs';
import { acceptance } from './conflict/score.mjs';
import { decision,missingSensitivity,sum,count,proportion,paired,sensitivity,describe,rate } from './stats.mjs';

const table=(names,fn)=>Object.fromEntries(names.map(n=>[n,fn(n)]));
const prop=(rows,test)=>proportion(count(rows,test),rows.length);
const metrics=['calls','tokens','inputTokens','outputTokens','cachedInputTokens','cacheWriteTokens','costUsd','seconds'];
const tiers=['strong','weak','medium','claude'];
const arms=['B','C','K','A'];
function cost(calls,parallel=false) {
  const out=table(metrics,k=>calls.length&&calls.every(c=>Number.isFinite(c.usage[k]))?sum(calls.map(c=>c.usage[k])):null);
  out.calls=calls.length;
  if (out.inputTokens!==null && out.outputTokens!==null) out.tokens=out.inputTokens+out.outputTokens;
  if (calls.length && calls.every(c=>Number.isFinite(c.clock.startMs)&&Number.isFinite(c.clock.endMs)))
    out.seconds=(parallel?Math.max(...calls.map(c=>c.clock.endMs))-Math.min(...calls.map(c=>c.clock.startMs)):
      sum(calls.map(c=>c.clock.endMs-c.clock.startMs)))/1000;
  return out;
}
const delta=(a,b)=>table(metrics,k=>a[k]===null||b[k]===null?null:a[k]-b[k]);
const costs=rows=>table(metrics,k=>describe(rows.map(r=>r[k])));
function path(calls,facts,free=false,masked=false) {
  const final=calls.at(-1),source=calls.at(-2),text=final?.summary??'',full=source?.summary??'';
  const card=final?.strategy==='fork_upstream'?'':masked?mask(l0(full)):l0(full);
  const g=grade(text,facts),complete=calls.every(done);
  return {runs:calls.filter(Boolean).map(c=>c.runId),pass:complete&&g.strict,done:final?.status==='done',
    complete,released:complete&&!g.issues.length,silent:complete&&g.silent,loose:complete&&g.loose,
    problems:done(final)?g.problems:{},wrong:g.wrong,origin:origin(full,card,g,facts,free),
    timeout:calls.some(c=>c?.timeout),cost:cost(calls.filter(Boolean))};
}
export function handoff(a) {
  const {facts,released}=solve(problem(a.phase,a.level,a.trial).files);
  const steps=Object.fromEntries(a.records.map(r=>[r.step,r.calls[0]]));
  const result={trial:a.trial,slot:a.slot,groups:{},cross:{},alarms:{},controlled:null,ordinary:null};
  const card=t=>l0(steps[t+'-seed']?.summary??'');
  for (const t of tiers) {
    if (!Object.hasOwn(steps,t+'-K-seed')) continue;
    const group=result.groups[t]={};
    for (const [first,last] of [['B','C'],['K','A']]) {
      const k=t+'-'+first+'-';
      if (!Object.hasOwn(steps,k+'seed')) continue;
      const initial=[steps[k+'seed'],steps[k+'first']];
      const trigger=done(initial[1])&&!!initial[1].issues.length;
      group[first]=path(initial,facts,first==='B');
      if (Object.hasOwn(steps,k+'ask')) {
        group[last]=trigger?path([...initial,steps[k+'ask'],steps[k+'redo']],facts,first==='B'):group[first];
        group[first].trigger=trigger;
        if (trigger && group[first].pass) assert(initial[1].issues.includes('unparsed') && initial[1].summary.trim().startsWith('```'));
      }
      if (Object.hasOwn(steps,k+'cross')) result.cross[t]=path([initial[0],steps[k+'cross']],facts);
    }
  }
  const main=cardValues(card('strong-K')), check=cardValues(card('strong-review'));
  result.agreement=compare(main,check);
  result.sameWrong=keys.filter(k=>main[k]&&main[k]===check[k]&&main[k]!==facts[k]);
  const answer=inspect(steps['strong-K-first']?.summary??'').valid;
  if (result.groups.strong.K.released) for (const t of tiers.slice(0,3)) {
    const review=t==='strong'?check:cardValues(card(t+'-K'));
    const k='stuck_lock_id',v=review[k];
    const replacement=JSON.stringify({...answer,[k]:released});
    const eligible=answer[k]===facts[k] && !inspect(replacement).issues.length;
    result.alarms[t]={...compare(answer,review),wrong:!result.groups.strong.K.pass,
      lock:!eligible?null:!v?'unknown':v===facts[k]?'correct':v===released?'sameWrong':'otherWrong'};
  }
  if (a.slot<12) {
    const original=card('strong-review'), masked=mask(original);
    const first=[steps['strong-review-seed'],steps['strong-review-masked']];
    const fixed=[...first,steps['strong-review-fixed'],steps['strong-review-redo']];
    result.controlled={present:original!==masked,failed:/lk-[0-9a-f]{40}/.test(masked),
      sourceCorrect:keys.every(k=>check[k]===facts[k]),hit:done(first[1])&&first[1].issues.includes('stuck_lock_id'),
      initial:path(first,facts,false,true),final:path(fixed,facts)};
    const seed=steps['strong-plain-seed'];
    result.ordinary={plain:path([seed,steps['strong-plain-first']],facts,true),fork:path([seed,steps['strong-plain-fork']],facts,true)};
  }
  return result;
}
function armSummary(rows) {
  const released=rows.filter(r=>r.released),done=rows.filter(r=>r.done);
  const silent=prop(released,r=>r.silent);
  return {pass:prop(rows,r=>r.pass),loose:prop(rows,r=>r.loose),
    falseBlock:prop(rows.filter(r=>r.loose),r=>!r.released),silent,allSilent:prop(rows,r=>r.silent),
    zeroErrorUpper:silent.n&&!silent.k?1-.05**(1/silent.n):null,
    wrongDone:prop(done,r=>!r.pass),doneBreakdown:{null:count(done,r=>r.complete&&r.problems.null),
      malformed:count(done,r=>r.complete&&!r.released&&!r.problems.null),silent:silent.k,execution:count(done,r=>!r.complete)},
    timeouts:count(rows,r=>r.timeout),problems:table(['unparsed','null','missing','format','extra','duplicate'],k=>sum(rows.map(r=>r.problems[k]??0))),
    fields:table(keys,k=>({wrong:count(rows,r=>r.wrong.includes(k)),sources:table(['correct','absent','truncated','copiedWrong','readerWrong','readerMissing','unknown'],
      f=>count(rows,r=>r.origin[k].state===f))})),cost:costs(rows.map(r=>r.cost))};
}
const contrast=pairs=>({paired:paired(pairs.map(([x,y])=>[x.pass,y.pass])),cost:costs(pairs.map(([x,y])=>delta(x.cost,y.cost)))});
function four(rows) {
  const all=rows.filter(r=>r.A);
  return {arms:table(arms,k=>armSummary(rows.flatMap(r=>r[k]?[r[k]]:[]))),
    comparisons:table(['A-B','K-B','A-K','C-B','A-C'],k=>contrast(all.map(r=>[r[k[0]],r[k[2]]]))),
    rescue:table(['K','B'],k=>{
      const triggered=all.filter(r=>r[k].trigger),final=k==='K'?'A':'C';
      const rescued=prop(triggered,r=>r[final].pass);
      const extra=costs(triggered.map(r=>delta(r[final].cost,r[k].cost)));
      if (!triggered.length) for (const v of Object.values(extra)) v.total=0;
      return {trigger:proportion(triggered.length,all.length),rescued,all:proportion(rescued.k,all.length),
        silent:prop(triggered,r=>r[final].silent),extra,perRescue:table(metrics,m=>extra[m].total===null?null:rate(extra[m].total,rescued.k))};
    })};
}
function alarmTable(rows) {
  return table(tiers.slice(0,3),t=>{
    const set=rows.flatMap(r=>r.alarms[t]?[r.alarms[t]]:[]);
    const outcomes=xs=>({alarm:prop(xs,r=>r.verdict==='alarm'),unknown:prop(xs,r=>r.verdict==='unknown'),formatDetected:proportion(0,xs.length)});
    const locks=set.filter(r=>r.lock);
    return {wrong:outcomes(set.filter(r=>r.wrong)),correct:outcomes(set.filter(r=>!r.wrong)),
      injected:{originalAlarm:prop(locks,r=>['sameWrong','otherWrong'].includes(r.lock)),
        alteredAlarm:prop(locks,r=>['correct','otherWrong'].includes(r.lock)),
        review:table(['correct','sameWrong','otherWrong','unknown'],k=>prop(locks,r=>r.lock===k))}};
  });
}
function controlled(set) {
  const valid=set.filter(r=>r.present&&!r.failed&&r.hit);
  return {noValue:count(set,r=>!r.present),masked:prop(set,r=>r.present),failed:prop(set,r=>r.failed),hit:prop(set,r=>r.hit),
    noHit:count(set,r=>r.present&&!r.hit),rescued:prop(valid,r=>r.final.pass&&!r.initial.pass),
    final:prop(set,r=>r.final.pass),cost:costs(set.map(r=>r.final.cost))};
}
function conflict(a) {
  const m=conflictProblem(a.trial,a.slot);
  const row={trial:a.trial,scene:m.scene};
  for (const r of a.records) {
    const calls=[...r.calls].sort((x,y)=>x.role.localeCompare(y.role));
    const scored=acceptance(m,{...r,calls});
    row[r.step]={...scored,mergeMs:r.mergeMs,runs:calls.map(c=>c.runId),cost:cost(calls,true)};
  }
  return row;
}
function parallel(rows) {
  const pairs=rows.map(r=>[r.worktree,r.shared]);
  const both=pairs.filter(p=>p.every(x=>x.complete&&x.overlapMs>0));
  return {all:contrast(pairs),overlap:contrast(both),missingDelta:describe(pairs.map(([a,b])=>a.unknown.length||b.unknown.length?null:(a.missing.length-b.missing.length)/2)),
    groups:table(['shared','worktree'],g=>{
      const set=rows.map(r=>r[g]),n=set.length*2;
      const total=k=>sum(set.map(r=>r[k].length));
      const unknown=total('unknown'),lo=total('lost'),hi=lo+total('unverified')+unknown;
      return {requested:n,pass:prop(set,r=>r.pass),missing:total('missing'),unknown,unverified:total('unverified'),lost:lo,
        finalMissing:rate(total('missing'),n-unknown),lossBounds:[rate(lo,n),rate(hi,n)],exactLoss:lo===hi?rate(lo,n):null,
        missingPerPair:describe(set.map(r=>r.unknown.length?null:r.missing.length/2)),mergeMs:describe(set.map(r=>r.mergeMs)),
        zeroOverlap:count(set,r=>r.overlapMs===0),unknownClock:count(set,r=>r.overlapMs===null),incomplete:count(set,r=>!r.complete),
        retained:count(set,r=>!r.missing.length&&!r.unknown.length),conflicts:count(set,r=>r.conflicts>0),merged:prop(set,r=>r.accepted),
        wrongDone:prop(set.filter(r=>r.complete),r=>!r.pass),unwarned:count(set,r=>!r.pass&&!r.warned),cost:costs(set.map(r=>r.cost))};
    })};
}
function observations(attempts) {
  const groups={};
  for (const a of attempts) for (const r of a.records) for (const c of r.calls) {
    const key=[a.phase,c.harness,c.version].join('/');
    (groups[key]??=[]).push(c);
  }
  return Object.entries(groups).map(([key,cs])=>{
    const states={};
    for (const c of cs) {
      const k=c.runStatus+'/'+c.status;
      states[k]=(states[k]??0)+1;
    }
    return {key,n:cs.length,states,actualHigh:count(cs,c=>c.observation.actualEffort==='high'),
      modelObserved:count(cs,c=>c.observation.actualModel),usage:costs(cs.map(c=>cost([c]))),
      events:table(['timeout','empty','processResidual','rate','auth','quota','network','service'],k=>{
        const visible=cs.filter(c=>c.observation[k]!==null);
        return {...prop(visible,c=>c.timeout&&k==='timeout'||c.observation[k]===true||c.observation.warnings.includes(k)),unknown:cs.length-visible.length};
      })};
  });
}
function protocol(rows) {
  const requests=rows.filter(r=>r.asked), bad=requests.filter(r=>r.parsed&&!r.draftPass);
  const good=requests.filter(r=>r.draftPass), observed=rows.filter(r=>r.replyObserved);
  const rescued=prop(bad,r=>r.pass),spoiled=prop(good,r=>!r.pass);
  const extra=costs(requests.map(r=>r.extraCost));
  if (!requests.length) for (const value of Object.values(extra)) value.total=0;
  const errors=rows.filter(r=>r.parsed&&!r.draftPass);
  return {protocol:prop(rows,r=>r.protocol),asked:prop(rows,r=>r.asked),empty:prop(rows,r=>r.emptyAsk),
    allAsked:prop(rows,r=>r.allAsked),wrongWithoutAsking:prop(rows,r=>r.emptyAsk&&!r.pass),
    draft:prop(rows,r=>r.draftPass),miss:table(['none','offTarget','partial','all','structure'],v=>prop(errors,r=>r.miss===v)),
    cut:prop(observed,r=>r.cut.length),cutFields:sum(observed.map(r=>r.cut.length)),
    copied:prop(rows.filter(r=>r.prefix),r=>r.copied),rescued,spoiled,net:rate(rescued.k-spoiled.k,rows.length),
    extra,perRescue:rescued.k?table(metrics,k=>extra[k].total===null?null:extra[k].total/rescued.k):null};
}
function outcomes(rows) {
  const silent=prop(rows,r=>r.silent);
  return {pass:prop(rows,r=>r.pass),silent,zeroSilentUpper:silent.n&&!silent.k?1-.05**(1/silent.n):null,
    wrongDone:prop(rows.filter(r=>r.done),r=>!r.pass),
    problems:table(['unparsed','null','missing','format','extra','duplicate'],k=>sum(rows.map(r=>r.problems[k]??0))),
    cost:costs(rows.map(r=>r.cost))};
}
const pairsOf=(rows,a,b)=>rows.filter(r=>r[a]&&r[b]&&!r[a].fault&&!r[b].fault).map(r=>[r[a],r[b]]);
function comparison(pairs) {
  const left=pairs.map(p=>p[0]),right=pairs.map(p=>p[1]);
  return {...contrast(pairs),left:outcomes(left),right:outcomes(right),
    silentOverlap:paired(pairs.map(([x,y])=>[x.silent,y.silent])),
    asked:contrast(pairs.filter(([x])=>x.asked)),noAsk:contrast(pairs.filter(([x])=>x.emptyAsk))};
}
function ports(rows) {
  const asked=rows.filter(r=>r.port.asked);
  return {asked:prop(rows,r=>r.port.asked),unaskedValue:prop(rows,r=>r.port.unaskedValue),
    response:table(['unknown','correct','incorrect','other'],k=>prop(asked,r=>r.port.response===k)),
    numeric:prop(asked,r=>['correct','incorrect'].includes(r.port.response)),
    delivered:prop(asked,r=>r.port.delivered),correct:prop(rows,r=>r.port.correct),
    seven:prop(rows,r=>r.port.seven),damaged:prop(rows,r=>r.port.damaged),pass:prop(rows,r=>r.pass)};
}
function lateAnalysis(batch,calls) {
  const {attempts,config,plan}=batch;
  const lookup=new Map(calls.map(c=>[c.runId,c]));
  const rows=attempts.filter(a=>a.phase==='formal').map(scorePaths);
  for (const row of rows) for (const group of Object.values(row.groups)) for (const branch of Object.values(group)) {
    branch.cost=cost(branch.runs.map(id=>lookup.get(id)));
    branch.extraCost=cost(branch.extra.map(id=>lookup.get(id)));
  }
  const original=rows.filter(r=>r.design!=='reserve');
  const common=original.filter(r=>r.slot<24);
  const byTier=(rs,t)=>rs.flatMap(r=>r.groups[t]?[r.groups[t]]:[]);
  const main=byTier(rows,'strong'), base=byTier(original,'strong');
  const effective=pairsOf(main,'Q','P'), first=pairsOf(base,'Q','P');
  const binary=ps=>ps.map(([x,y])=>[x.pass,y.pass]);
  const silent=ps=>count(ps,([q])=>q.silent);
  const finished=batch.complete && !config.smoke && batch.debug?.accepted;
  const primary=finished?decision(binary(effective),silent(effective)):null;
  const voids=attempts.flatMap(a=>a.records.flatMap(r=>r.calls.filter(c=>c.observation.fault).map(c=>({
    phase:a.phase,trial:a.trial,slot:a.slot,harness:c.harness,tier:c.tier,group:c.group,step:c.role,
    reason:c.observation.fault,location:c.observation.terminal,runId:c.runId,cost:cost([c])}))));
  const mapping=attempts.filter(a=>a.phase==='formal').map(a=>({slot:a.slot,trial:a.trial,
    original:config.smoke?a.trial:plan.planned[a.slot].trial,void:a.void,cost:cost(allCalls([a]))}));
  const parallelRows=attempts.filter(a=>a.phase==='conflict'&&!allCalls([a]).some(c=>c.observation.fault)).map(conflict);
  const valid=(r,t)=>r.groups[t]&&!r.groups[t].Q.fault&&!r.groups[t].P.fault;
  const effect=(r,t)=>Number(r.groups[t].Q.pass)-Number(r.groups[t].P.pass);
  const missing=pairsOf(base,'B','A'),complete=pairsOf(base,'C','P');
  const full=complete.filter(([,p])=>p.fullCard);
  const breakDown=Map.groupBy(voids,v=>[v.phase,v.harness,v.tier,v.group,v.step,v.reason].join('/'));
  return {design:2,stub:config.stub,smoke:config.smoke,complete:batch.complete,debug:batch.debug??null,
    stop:batch.stop??null,meter:batch.meter??null,calls:calls.length,
    budget:{previous:config.previous,cap:config.cap,cumulative:calls.length+config.previous,
      providers:table(['codex','claude'],h=>count(calls,c=>c.harness===h))},
    usage:costs(calls.map(c=>cost([c]))),
    executionSeconds:describe(attempts.flatMap(a=>a.records.filter(r=>r.calls.length).map(r=>cost(r.calls,a.phase==='conflict').seconds))),
    mergeSeconds:sum(attempts.flatMap(a=>a.records.map(r=>(r.mergeMs??0)/1000))),
    wallSeconds:batch.ended?(batch.ended-batch.started)/1000:null,
    pauses:batch.pauses,pauseSeconds:sum(batch.pauses.filter(p=>p.end).map(p=>(p.end-p.start)/1000)),
    observations:observations(attempts),voids,voidCounts:Object.fromEntries([...breakDown].map(([k,v])=>[k,v.length])),
    moderation:voids.filter(v=>v.reason==='moderation'),mapping,
    notStarted:attempts.flatMap(a=>a.records.filter(r=>r.skip).map(r=>[a.key,r.step,r.skip])),
    unrunQuestions:[...plan.debug,...plan.planned].filter(q=>!attempts.some(a=>a.key===q.key)).map(q=>q.key),
    primary,original:paired(binary(first)),sensitivity:finished?missingSensitivity(binary(first),silent(first),primary):null,
    tiers:table(tiers,t=>{
      const set=byTier(t==='strong'?rows:common,t),pairs=pairsOf(set,'Q','P');
      const summary=comparison(pairs),details=protocol(pairs.map(([x])=>x));
      const {n,L,W}=summary.paired;
      return {...summary,protocol:details,common:contrast(pairsOf(byTier(common,t),'Q','P')),
        retainAdvance:!finished?null:t==='strong'?!primary.trial:n<24||L-W>=3||details.wrongWithoutAsking.k>=3||silent(pairs)>0||!primary.trial};
    }),
    tierDifference:table(tiers.flatMap((x,i)=>tiers.slice(i+1).map(y=>x+'-'+y)),key=>{
      const [x,y]=key.split('-');
      return describe(common.filter(r=>valid(r,x)&&valid(r,y)).map(r=>effect(r,x)-effect(r,y)));
    }),
    noList:table(['strong','weak'],t=>{
      const set=byTier(common,t),vsQ=pairsOf(set,'N','Q'),vsP=pairsOf(set,'N','P');
      const n=set.map(x=>x.N).filter(x=>x&&!x.fault);
      const diff=contrast(vsQ);
      return {vsQ:diff,vsP:contrast(vsP),...outcomes(n),asked:prop(n,x=>x.asked),empty:prop(n,x=>x.emptyAsk),
        protocol:prop(n,x=>x.protocol),questions:describe(n.map(x=>x.questions)),
        requireFields:diff.paired.L-diff.paired.W>=3||n.some(x=>x.silent)?true:vsQ.length===24?false:null,
        fields:table(keys,k=>{
          const absent=n.filter(x=>!x.fields[k].original);
          return table(['full','delivered','correct'],key=>prop(absent,x=>x.fields[k][key]));
        })};
    }),
    recheck:comparison(pairsOf(base,'R','Q')),
    missingHosts:{...comparison(missing),...table(['A','B'],g=>{
      const set=missing.map(p=>p[g==='A'?1:0]);
      return {all:ports(set),requested:ports(set.filter(x=>x.asked))};
    })},
    fullCard:{all:comparison(complete),confirmed:comparison(full),Pcorrect:count(full,([,p])=>p.pass),
      protocol:protocol(complete.map(([c])=>c)),confirmedProtocol:protocol(full.map(([c])=>c))},
    parallel:table(['paragraphs','overwrite'],scene=>parallel(parallelRows.filter(r=>r.scene===scene))),rows,parallelRows};
}

export function analyze(batch) {
  const calls=validate(batch);
  if (batch.config.design===2) return lateAnalysis(batch,calls);
  const {attempts}=batch;
  const valid=attempts.filter(a=>!a.void);
  const rows=valid.filter(a=>a.phase==='formal').map(handoff);
  const parallelRows=valid.filter(a=>a.phase==='conflict').map(conflict);
  const primary=rs=>rs.map(r=>[r.groups.strong.A.pass,r.groups.strong.B.pass]);
  const originals=primary(rows.filter(r=>r.trial===batch.plan?.planned[r.slot]?.trial));
  const common=rows.filter(r=>r.slot<24),sub=rows.filter(r=>r.ordinary),masked=sub.map(r=>r.controlled);
  const effect=(r,t)=>Number(r.groups[t].A.pass)-Number(r.groups[t].B.pass);
  const cross=rows.map(r=>({SS:r.groups.strong.K,WW:r.groups.weak.K,SW:r.cross.strong,WS:r.cross.weak}));
  const planned=batch.plan?.planned??[];
  const claude=calls.filter(c=>c.tier==='claude');
  const usd=claude.every(c=>Number.isFinite(c.usage.costUsd))?sum(claude.map(c=>c.usage.costUsd)):null;
  return {stub:batch.config.stub,complete:batch.complete,calibration:selection(valid),
    budget:{cap:batch.config.cap,claudeUsd:usd,claudeCalls:claude.length,codexCalls:calls.length-claude.length,
      claudeComplete:count(rows,r=>r.groups.claude),claudeUsdLimit:batch.config.claudeUsdLimit},
    unrunQuestions:planned.filter(q=>!attempts.some(a=>a.key===q.key)).map(q=>q.key),meter:batch.meter??null,
    calls:calls.length,usage:costs(calls.map(c=>cost([c]))),wallSeconds:batch.ended?(batch.ended-batch.started)/1000:null,
    pauses:batch.pauses,observations:observations(attempts),notStarted:attempts.flatMap(a=>a.records.filter(r=>r.skip).map(r=>[a.key,r.step,r.skip])),
    mapping:attempts.slice(24).map(a=>[a.phase,a.slot,batch.plan.planned[a.slot+(a.phase==='conflict'?48:0)].trial,a.trial,a.void]),
    P1:{original:paired(originals),sensitivity:sensitivity(originals),final:paired(primary(rows),true)},
    P2:table(tiers,t=>four(rows.flatMap(r=>r.groups[t]?[r.groups[t]]:[]))),
    P3:{transfer:table(['SS-SW','WS-WW','SS-WS','SW-WW'],k=>contrast(cross.map(r=>[r[k.slice(0,2)],r[k.slice(3)]]))),
      common:table(tiers.slice(0,3),t=>contrast(common.map(r=>[r.groups[t].A,r.groups[t].B]))),
      tierDifference:table(['strong-weak','strong-medium','medium-weak'],k=>describe(common.map(r=>effect(r,k.split('-')[0])-effect(r,k.split('-')[1]))))},
    agreement:{all:prop(rows,r=>r.agreement.verdict==='same'),sameWrong:count(rows,r=>r.sameWrong.length),
      fields:table(keys,k=>({...table(['same','different','unknown'],f=>prop(rows,r=>r.agreement.fields[k]===f)),sameWrong:count(rows,r=>r.sameWrong.includes(k))}))},
    alarms:alarmTable(rows),controlled:{all:controlled(masked),correct:controlled(masked.filter(r=>r.sourceCorrect)),other:controlled(masked.filter(r=>!r.sourceCorrect))},
    ordinary:{BvsPlain:contrast(sub.map(r=>[r.groups.strong.B,r.ordinary.plain])),forkVsPlain:contrast(sub.map(r=>[r.ordinary.fork,r.ordinary.plain]))},
    parallel:table(['paragraphs','overwrite'],scene=>parallel(parallelRows.filter(r=>r.scene===scene))),rows,parallelRows};
}
if (import.meta.main) console.log(JSON.stringify(analyze(readBatch(resolve(process.argv[2]))),null,2));

import assert from 'node:assert/strict';
import { hash, problem } from './handoff/problem.mjs';
import { conflictProblem } from './conflict/problem.mjs';

export const standard = [48,24,12,12,24,18,0,4];
export function budget([n,w,b,d,s,c,x,r] = standard) {
  const min = 132+11*n+4*w+3*(b+d)+4*s+4*c+4*x;
  const max = min+4*n+8*w+4*s+4*x;
  return { min, max, cap:max+r*(15+(b?3:0)+(d?3:0)+(w?12:0)+(s?8:0)+(x?8:0)) };
}
const seq = (start,n) => Array.from({length:n},(_,i)=>start+i);
export const ordered = list => list.sort((a,b)=>hash('design-v2/order/'+a).localeCompare(hash('design-v2/order/'+b)) || a-b);
export const numbers = [...ordered(seq(401,60)),...ordered(seq(461,6))];
export const calibration = seq(281,18).map((trial,i)=>question('screen',trial,Math.floor(i/6)+1,i));
export const confirm = level => seq(275,6).map((trial,i)=>question('confirm',trial,level,i));
export const formal = level => [...numbers.slice(0,48).map((t,i)=>question('formal',t,level,i)),
  ...numbers.slice(0,18).map((t,i)=>question('conflict',t,level,i))];
export function question(phase,trial,level,slot) {
  assert(['screen','confirm','formal','conflict'].includes(phase));
  if (phase==='formal'||phase==='conflict') assert(numbers.includes(trial),'reserved trial out of range');
  const conflict = phase==='conflict', main = phase==='formal';
  const key = phase+'/'+trial;
  const material = conflict ? conflictProblem(trial,slot) : problem(phase,level,trial);
  const q = {key,phase,trial,level,slot,draw:material.draw??0,digest:hash(JSON.stringify(material))};
  const steps = [];
  const priority = id => hash('design-v2/order/'+key+'/'+id);
  if (conflict) {
    for (const id of ['shared','worktree']) steps.push({id,kind:'pair',tier:'strong',deps:[],
      order:priority(id+'/A') < priority(id+'/B') ? 'AB':'BA'});
  } else {
    function branch(source,group,cross,ask) {
      const prefix = source+'-'+group;
      const add = (kind,deps,tier=source) => {
        const id = prefix+'-'+kind;
        steps.push({id,source,group,kind,tier,deps});
        return id;
      };
      const seed = add('seed',[]);
      if (group==='review') {
        if (slot<12) add('redo',[add('fixed',[add('masked',[seed])])]);
        return;
      }
      const first = add('first',[seed]);
      if (group==='plain') add('fork',[first]);
      const readers = [first];
      if (cross) readers.push(add('cross',[seed],source==='strong'?'weak':'strong'));
      if (ask) add('redo',[add('ask',readers)]);
    }
    for (const tier of main ? ['strong','weak','medium',...(slot<24?['claude']:[])] : ['strong']) {
      const four = tier==='strong'||slot<24;
      if (four) branch(tier,'B',false,main);
      branch(tier,'K',main && ['strong','weak'].includes(tier),main && four);
    }
    if (phase==='screen') branch('strong','solo');
    if (main) {
      branch('strong','review');
      if (slot<12) branch('strong','plain');
      // Never mutate a source until all original investigations and readers are sealed.
      for (const s of steps.filter(s=>['ask','fixed'].includes(s.kind)))
        s.after = steps.filter(t=>['seed','first','cross','masked','fork'].includes(t.kind)).map(t=>t.id);
    }
  }
  const done = new Set();
  q.steps = [];
  while (steps.length) {
    const next = steps.filter(s=>[...s.deps,...(s.after??[])].every(d=>done.has(d)))
      .sort((a,b)=>priority(a.id).localeCompare(priority(b.id))||a.id.localeCompare(b.id))[0];
    assert(next);
    steps.splice(steps.indexOf(next),1);
    delete next.after;
    done.add(next.id);
    q.steps.push(next);
  }
  return q;
}

export function choose(groups) {
  return groups.filter(g=>g.solo>=5 && g.B+g.K>=3 && g.B+g.K<=10)
    .sort((a,b)=>Math.abs(a.B+a.K-7)-Math.abs(b.B+b.K-7)||a.level-b.level)[0]?.level ?? null;
}
export function freeze(level) {
  const planned = formal(level);
  // Same reserve numbers, same material regardless of which original slot fails.
  return { planned, reserves:numbers.slice(48,52).map(t=>question('formal',t,level,0)) };
}
export function nextQuestion(plan, attempts) {
  let index=0, used=0, current=plan.planned[0];
  for (const item of attempts) {
    assert(current && item.key===current.key && item.slot===current.slot,'wrong replacement or order');
    if (item.void && current.phase==='formal' && used<plan.reserves.length) {
      const r = plan.reserves[used++];
      current=question('formal',r.trial,r.level,current.slot);
    } else current=plan.planned[++index];
  }
  return current;
}
export function gate(calls, size=1) {
  return calls.length+size>budget().cap?'cap':null;
}
export function providers(q) {
  return q.steps.some(s=>s.tier==='claude')?['codex','claude']:['codex'];
}
export function enough(reading) {
  return reading.simulated || (!reading.pause && Number.isFinite(reading.remaining) && reading.remaining>0 &&
    Number.isFinite(reading.precision) && reading.precision>0);
}

// Classifier accepts only terminal diagnostics. Intermediate errors remain observations.
export function reason({code,failed,timeout,diagnostic}) {
  if (timeout || (!failed && code===0)) return null;
  return ['rate','quota','auth','service','network'].find(k=>diagnostic.includes(k)) ?? null;
}
export function diagnostics(text) {
  return Object.entries({quota:/quota exceeded|insufficient_quota|usage limit|out of credits/i,
    rate:/\b429\b|rate.?limit|too many requests/i,auth:/\b401\b|invalid.api.key|authentication.failed|token expired|unauthorized/i,
    service:/\b5\d\d\b|service unavailable/i,network:/ECONNRESET|ENOTFOUND|EAI_AGAIN|connection (reset|interrupted)|DNS failure/i})
    .filter(([,re])=>re.test(text)).map(([k])=>k);
}

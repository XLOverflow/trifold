import assert from 'node:assert/strict';
import { hash, problem } from './handoff/problem.mjs';
import { conflictProblem } from './conflict/problem.mjs';

export const standard = [48,24,12,12,24,18,0,4];
// Historical cumulative limits are only used when replaying the old designs.
export function budget(scale) {
  if (!scale) return {min:992,max:1512,reserves:72,previous:142,cap:1800};
  const [n,w,b,d,s,c,x,r]=scale;
  const min = 132+11*n+4*w+3*(b+d)+4*s+4*c+4*x;
  const max = min+4*n+8*w+4*s+4*x;
  return { min, max, cap:max+r*(15+(b?3:0)+(d?3:0)+(w?12:0)+(s?8:0)+(x?8:0)) };
}
export const callCount=q=>q.steps.reduce((n,s)=>n+(s.kind==='pair'?2:1),0);
export function batchBudget(plan,cap) {
  const maximum=[...plan.debug,...plan.planned,...plan.reserves].reduce((n,q)=>n+callCount(q),0);
  cap??=maximum;
  assert(Number.isSafeInteger(cap)&&cap>0,'--cap must be a positive integer');
  return {cap,previous:0};
}
const seq = (start,n) => Array.from({length:n},(_,i)=>start+i);
export const ordered = list => list.sort((a,b)=>hash('design-v2/order/'+a).localeCompare(hash('design-v2/order/'+b)) || a-b);
export const numbers = [...ordered(seq(401,60)),...ordered(seq(461,6))];
export const calibration = seq(281,18).map((trial,i)=>question('screen',trial,Math.floor(i/6)+1,i));
export const confirm = level => seq(275,6).map((trial,i)=>question('confirm',trial,level,i));
export const formal = level => [...numbers.slice(0,48).map((t,i)=>question('formal',t,level,i)),
  ...numbers.slice(0,18).map((t,i)=>question('conflict',t,level,i))];
export const trials=ordered([...seq(401,60),...seq(501,48)]);
export const tiers=['strong','weak','medium','claude'];
export function question(phase,trial,level,slot,design='legacy') {
  const modern=design!=='legacy', debug=phase==='debug', smoke=design==='smoke', reserve=design==='reserve';
  if (modern) {
    assert(['v2','smoke','reserve'].includes(design) && Number.isInteger(slot) && slot>=0 && level===3 && ['debug','formal','conflict'].includes(phase));
    assert(smoke?[462,463,464].includes(trial):debug?trial===251+slot && slot<12:trials.includes(trial));
  } else {
    assert(['screen','confirm','formal','conflict'].includes(phase));
    if (phase==='formal'||phase==='conflict') assert(numbers.includes(trial),'reserved trial out of range');
  }
  const conflict = phase==='conflict', main = phase==='formal';
  const key = phase+'/'+trial;
  const material = conflict ? conflictProblem(trial,slot) : problem(phase,level,trial,modern);
  const q = {key,phase,trial,level,slot,draw:material.draw??0,digest:hash(JSON.stringify(material))};
  if (modern) Object.assign(q,{design,redraws:material.redraws??[]});
  const steps = [];
  const priority = id => hash('design-v2/order/'+key+'/'+id);
  if (conflict) {
    for (const id of ['shared','worktree']) steps.push({id,kind:'pair',tier:'strong',deps:[],
      order:priority(id+'/A') < priority(id+'/B') ? 'AB':'BA'});
  } else if (modern) {
    for (const tier of !reserve && slot<(debug?4:24)?tiers:['strong']) {
      function add(group,kind,deps=[],origin=group,request,after=[]) {
        const id=[tier,group,kind].join('-'), seedId=tier+'-'+origin+'-seed';
        steps.push({id,source:tier,tier,group,kind,deps,seedId,...(request?{request}:{}),after});
        return id;
      }
      function follow(group,origin,request,after=[]) {
        const reply=add(group,group==='R'?'recheck':'fork',[request],origin,request,after);
        return add(group,'final',[reply],origin,request);
      }
      const p=add('P','seed'), q=add('Q','seed');
      add('P','final',[p]);
      const draft=add('Q','draft',[q]);
      const last=follow('Q','Q',draft);
      if (reserve) continue;
      if (['strong','weak'].includes(tier) && slot<(debug?2:24))
        follow('N','Q',add('N','query',[q],'Q'));
      if (debug || tier!=='strong') continue;
      if (slot<12) follow('R','Q',draft,[last]);
      if (slot>=24 && slot<36) {
        const missing=add('A','draft',[add('A','seed')]);
        const a=follow('A','A',missing);
        follow('B','A',missing,[a]);
      }
      if (slot>=36 && slot<48) follow('C','P',add('C','draft',[p],'P'));
    }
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

// Scene alternates with the slot, so the mixed pairs swap roles every second slot.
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
      Math.floor((slot-13)/2)%2?['strong','claude']:['claude','strong'];
    return {...q,design:'stage03',pairing,steps:q.steps.map(s=>({...s,tier:roles.includes('claude')?'claude':'strong',roles}))};
  });
  return [...handoff,...conflict];
}
export function choose(groups) {
  return groups.filter(g=>g.solo>=5 && g.B+g.K>=3 && g.B+g.K<=10)
    .sort((a,b)=>Math.abs(a.B+a.K-7)-Math.abs(b.B+b.K-7)||a.level-b.level)[0]?.level ?? null;
}
export function freeze(level,smoke=false,stage) {
  if (stage) {
    // 0.3a needs only Codex logins. 0.3b holds every step that involves Claude, plus the strong tier it is paired with.
    const part={'0.3':()=>true,'0.3a':q=>q.pairing?q.pairing==='codex':['weak','medium'],'0.3b':q=>q.pairing?q.pairing!=='codex':['strong','claude']}[stage];
    assert(part,'unknown stage');
    const planned=stage03().flatMap(q=>{
      const keep=part(q);
      return Array.isArray(keep)?[{...q,steps:q.steps.filter(s=>keep.includes(s.tier))}]:keep?[q]:[];
    });
    return {debug:[],planned,reserves:[]};
  }
  if (level===undefined) {
    const make=(phase,t,i)=>question(phase,t,3,i,smoke?'smoke':'v2');
    if (smoke) return {debug:[],planned:[...[462,463,464].map((t,i)=>make('formal',t,[0,24,36][i])),
      make('conflict',462,0),make('conflict',463,1)],reserves:[]};
    return {debug:seq(251,12).map((t,i)=>make('debug',t,i)),
      planned:[...trials.slice(0,96).map((t,i)=>make('formal',t,i)),...trials.slice(0,18).map((t,i)=>make('conflict',t,i))],
      reserves:trials.slice(96).map((t,i)=>question('formal',t,3,i,'reserve'))};
  }
  const planned = formal(level);
  // Same reserve numbers, same material regardless of which original slot fails.
  return { planned, reserves:numbers.slice(48,52).map(t=>question('formal',t,level,0)) };
}
export function nextQuestion(plan, attempts) {
  let index=0, used=0, current=plan.planned[0];
  for (const item of attempts) {
    assert(current && item.key===current.key && item.slot===current.slot,'wrong replacement or order');
    if (item.design!=='smoke' && item.void && current.phase==='formal' && used<plan.reserves.length) {
      const r = plan.reserves[used++];
      current=r.design?{...r,slot:current.slot}:question('formal',r.trial,r.level,current.slot);
    } else current=plan.planned[++index];
  }
  return current;
}
export function gate(calls, size=1, config=budget()) {
  return calls.length+size+(config.previous??0)>config.cap?'cap':null;
}
export function providers(q) {
  return q.steps.some(s=>s.tier==='claude')?['codex','claude']:['codex'];
}
// Keep a reserve for a whole question. Existing credit may cover Codex's weekly window.
export function account(at,windows,credits=0) {
  assert(windows.length && windows.every(w=>Number.isFinite(w.used)&&Number.isFinite(w.resetsAt)),'missing account reading');
  const active=windows.filter(w=>w.resetsAt>at && !(w.weekly && credits>0));
  const low=active.filter(w=>w.used>=95);
  return {at,windows,credits,remaining:Math.max(0,Math.min(100,...active.map(w=>100-w.used))),
    precision:1,pause:!!low.length,until:low.length?Math.max(...low.map(w=>w.resetsAt)):null};
}
export function enough(reading) {
  return reading.simulated || (!reading.pause && Number.isFinite(reading.remaining) && reading.remaining>0 &&
    Number.isFinite(reading.precision) && reading.precision>0);
}

// Classifier accepts only terminal diagnostics. Intermediate errors remain observations.
export function reason({code,failed,timeout,diagnostic}) {
  if (timeout || !failed && !code) return null;
  return ['moderation','quota','rate','auth','service','network'].find(k=>diagnostic.includes(k)) ?? null;
}
export function legacyDiagnostics(text) {
  return Object.entries({quota:/quota exceeded|insufficient_quota|usage limit|out of credits/i,
    rate:/\b429\b|rate.?limit|too many requests/i,auth:/\b401\b|invalid.api.key|authentication.failed|token expired|unauthorized/i,
    service:/\b5\d\d\b|service unavailable/i,network:/ECONNRESET|ENOTFOUND|EAI_AGAIN|connection (reset|interrupted)|DNS failure/i})
    .filter(([,re])=>re.test(text)).map(([k])=>k);
}


export function diagnostics(text) {
  const status=String.raw`(?:\bHTTP(?:\/[\d.]+)?\s+|\b(?:http_status|status_code|statusCode|status)\b["']?\s*[:=]\s*["']?)`;
  const http=code=>new RegExp(status+code+'\\b','i').test(text);
  const flags={
    moderation:/["']?(?:code|type)["']?\s*[:=]\s*["']?(?:content_filter(?:ed)?|content_policy_violation|safety_filter)\b/i.test(text) ||
      /Invalid prompt/i.test(text)&&/flagged as potentially violating our usage policy/i.test(text),
    quota:/quota exceeded|insufficient_quota|usage limit|out of credits/i.test(text),
    rate:http('429')||/rate.?limit|too many requests/i.test(text),
    auth:http('40[13]')||/failed to authenticate|OAuth access token has expired|invalid.api.key|authentication.failed|token expired|unauthorized/i.test(text),
    service:http('5[0-9]{2}')||/service unavailable/i.test(text),
    network:/ECONNRESET|ENOTFOUND|EAI_AGAIN|connection (reset|interrupted|closed)|stream disconnected|DNS failure/i.test(text)
  };
  return Object.keys(flags).filter(k=>flags[k]);
}

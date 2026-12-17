import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { trials } from '../plan.mjs';
import { hash, meanings, problem, solve } from '../handoff/problem.mjs';
import { unfence } from '../handoff/check.mjs';
import { grade } from '../handoff/score.mjs';

const rules = [
  ['bid', 'choose the supplier with the lowest combined parts and delivery cost (A+B)'],
  ['flow', 'choose the route with the highest two-leg capacity (the smaller of A and B)'],
  ['audit', 'choose the account with the largest absolute discrepancy between ledgers A and B'],
];
const slots = [1,2,3,4];
const oldGoal = 'Using evidence/{events,deploys,hosts}.jsonl available to initial investigators only (first event row sets service, environment, operator and inclusive window), diagnose the outage and return just one final JSON object with exactly '+meanings+' using verbatim IDs and flag, decimal numbers without units and null for unknowns.';

// Each desk has conflicting revisions in a different order. No cross-desk data in a packet.
function distributed([family, objective], batch) {
  const id = family+'-'+batch;
  const packets = {};
  for (const side of ['A','B']) {
    const digest = label => hash([id,side,label].join('/'));
    const rows = slots.flatMap(i => [1,2,3].map(revision => {
      const key = side+i+'-'+revision;
      return {slot:i,revision,value:1000+parseInt(digest(key).slice(0,8),16)%9000,
        approved:revision===1 || digest('ok'+key)[0]<'9'};
    }));
    packets[side] = rows.sort((a,b)=>digest(JSON.stringify(a)).localeCompare(digest(JSON.stringify(b))));
  }
  const goal = 'For '+id+', using the latest approved revision per slot (1 through 4) from two private feeds A and B (each delivered only to its independent reader identified by a Point title starting with [A] or [B] respectively), '+objective+' and return only a final JSON object with integer fields A1,A2,A3,A4,B1,B2,B3,B4 for the selected readings, winner for the winning slot and score for its metric.';
  return {id, family, goal, packets};
}
export const questions = [
  ...trials.slice(0,24).map(trial=>({id:String(trial),family:'incident',goal:oldGoal,files:problem('formal',3,trial,true).files})),
  ...rules.flatMap(rule=>slots.map(batch=>distributed(rule,batch))),
];
export const arms = ['strong','weak','claude','mixed'];
export const jobs = questions.flatMap((q,i)=>arms.flatMap(arm=>[1,2].map(repeat=>({
  key:[q.id,arm,repeat].join('.'), id:q.id, arm, repeat,
  planner:arm==='mixed' ? (i%2 ? 'claude' : 'strong') : arm,
}))));
export const tierFor = (job, root) => job.arm==='mixed' && !root
  ? (job.planner==='strong'?'claude':'strong') : job.planner;

export function reference(q) {
  if (q.files) return solve(q.files).facts;
  const facts = {};
  for (const [side,rows] of Object.entries(q.packets)) for (const i of slots) {
    facts[side+i] = rows.filter(x=>x.slot===i && x.approved).sort((a,b)=>b.revision-a.revision)[0].value;
  }
  const scores = slots.map(i=>{
    const a=facts['A'+i], b=facts['B'+i];
    return q.family==='bid'?a+b:q.family==='flow'?Math.min(a,b):Math.abs(a-b);
  });
  const score = (q.family==='bid'?Math.min:Math.max)(...scores);
  assert.equal(scores.filter(x=>x===score).length,1);
  return {...facts,winner:scores.indexOf(score)+1,score};
}

// No searching for the best terminal answer, no repair of a bad graph.
export function layout(q,{points,edges}) {
  const roots = points.filter(p=>!edges.some(e=>e.toPointId===p.id));
  const sinks = points.filter(p=>!edges.some(e=>e.fromPointId===p.id));
  const readers = {};
  for (const side of Object.keys(q.packets??{})) {
    const hits=roots.filter(p=>p.title.startsWith('['+side+']'));
    if (hits.length===1) readers[side]=hits[0].id;
  }
  return {roots:roots.map(p=>p.id),readers,sink:sinks.length===1?sinks[0].id:null,
    split:points.length>1,routed:!!(readers.A && readers.B && sinks.length===1)};
}

export function finalGrade(q,text) {
  const facts=reference(q);
  if (q.files) return grade(text,facts);
  const raw=unfence(text);
  let data;
  try { data=JSON.parse(raw); } catch {}
  if (!data || Array.isArray(data) || typeof data!=='object') return {strict:false,issues:['unparsed']};
  const issues=Object.keys(facts).filter(k=>!Number.isSafeInteger(data[k]) ||
    (/^[AB]/.test(k) && !/^[1-9]\d{3}$/.test(data[k])) || (k==='winner' && !slots.includes(data[k])));
  if (Object.keys(data).some(k=>!Object.hasOwn(facts,k)) ||
      (raw.match(/"(?:[^"\\]|\\.)*"\s*:/g)??[]).length!==Object.keys(data).length) issues.push('extra or duplicate');
  const wrong=Object.keys(facts).filter(k=>!issues.includes(k) && data[k]!==facts[k]);
  return {strict:isDeepStrictEqual(data,facts)&&!issues.length,issues,wrong};
}

const has = (text,value) => new RegExp('(?<![\\w-])'+value+'(?![\\w-])').test(text);
const summary = p=>p.conclusion?.summary??'';

// A well-formed wrong value is a correctness miss, not proof of an omission.
function supplied(q,text,key,value) {
  if (has(text,value)) return true;
  const token=text.match(new RegExp('\\b'+key+'\\b["\x60]*\\s*[:=]\\s*["\x60]*([\\w:-]+)'))?.[1];
  if (!token) return false;
  return q.files ? !!grade(JSON.stringify({[key]:token}),{[key]:value}).valid[key] : /^[1-9]\d{3}$/.test(token);
}

export function score(q,record) {
  const {points,edges,runsByPoint}=record.graph;
  const {roots,readers,sink,split,routed}=layout(q,record.graph);
  const get=id=>points.find(p=>p.id===id);
  const run=p=>runsByPoint[p.id].find(r=>r.id===p.lastRunId);
  const done=p=>p.status==='done' && run(p)?.status==='done';
  const facts=reference(q), missing=[], cut=[], unchecked=[];
  const inputs=Object.entries(facts).filter(([k])=>!['winner','score'].includes(k));
  for (const [k,v] of inputs) {
    const owners=q.files?roots:[readers[k[0]]].filter(Boolean);
    if (owners.length && !owners.includes(sink) && owners.every(id=>done(get(id))) &&
      !owners.some(id=>supplied(q,summary(get(id)),k,v))) missing.push(k);
  }
  for (const {fromPointId:from,toPointId:to} of edges) {
    const parent=get(from), child=run(get(to));
    if (!done(parent) || !child) continue;
    const prompt=record.prompts[child.id]??'';
    if (child.sessionStrategy?.endsWith('_upstream') && prompt.split('\n').some(s=>
      s.startsWith('Continuing from upstream session ') && s.endsWith('('+from+').'))) continue;
    const line=prompt.split('\n').find(s=>s.startsWith('upstream | '+from+' | '));
    if (!line) { unchecked.push([from,to]); continue; }
    for (const [k,v] of inputs) if (has(summary(parent),v) && !has(line,v)) cut.push([from,to,k]);
  }
  const final=sink && done(get(sink)) ? finalGrade(q,summary(get(sink))) : null;
  if (final) missing.push(...final.issues.map(k=>'final.'+k));
  const blocked=points.filter(p=>p.status==='needs_human').map(p=>p.id);
  const pass=!!(sink && (q.files||routed) && !record.error && points.every(done) && final?.strict);
  return {pass,split,routed,steps:points.length,blocked,missing,cut,unchecked,final};
}

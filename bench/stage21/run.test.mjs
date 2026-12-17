import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { stage03 } from '../plan.mjs';
import { hash, problem } from '../handoff/problem.mjs';
import { questions, reference, finalGrade, jobs, layout, score } from './design.mjs';
import { fingerprint, compare } from './run.mjs';

const read=file=>readFileSync(file,'utf8');
const cli=join(import.meta.dirname,'run.mjs');
const fresh=t=>{
  const dir=mkdtempSync(join(tmpdir(),'stage21-test-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
};
function run(dir,key) {
  const args=[cli,'run','--stub','--subject','main','--job',key,'--out',dir];
  const row=JSON.parse(execFileSync(process.execPath,args,{encoding:'utf8',stdio:'pipe'}));
  const record=JSON.parse(read(join(dir,key,'record.json')));
  return {record,row};
}

test('frozen inputs match 0.3 exactly and include 12 unique distributed cases in 576 paired runs',()=>{
  assert.equal(fingerprint(),read(join(import.meta.dirname,'freeze.sha256')).trim());
  const old=stage03().filter(q=>q.phase==='formal');
  assert.equal(old.length,24);
  assert.equal(questions.length,36);
  old.forEach(({trial,digest},i)=>{
    assert.equal(String(trial),questions[i].id);
    const material=problem('formal',3,trial,true);
    assert.equal(hash(JSON.stringify(material)),digest);
    assert.deepEqual(questions[i].files,material.files);
  });
  assert.equal(new Set(questions.slice(24).map(q=>JSON.stringify(q.packets))).size,12);
  for (const q of questions) {
    const answer=reference(q), text=JSON.stringify(answer);
    assert(finalGrade(q,text).strict);
    for (const key of Object.keys(answer)) {
      const partial={...answer}; delete partial[key];
      assert(!finalGrade(q,JSON.stringify(partial)).strict);
    }
    assert(!finalGrade(q,text.replace('{','{"winner":1,')).strict);
    assert(!finalGrade(q,'').strict);
    if (q.packets) {
      assert(!finalGrade(q,JSON.stringify({...answer,score:answer.score+1})).strict);
      assert(!finalGrade(q,JSON.stringify({...answer,A1:String(answer.A1)})).strict);
    }
  }
  assert.equal(new Set(jobs.map(j=>j.key)).size*2,576);
  assert.equal(jobs.filter(j=>j.arm==='mixed' && j.planner==='claude').length,36);
});

test('real main planner API and ready waves with fake CLIs, no inbox or solution in the planner input',t=>{
  const dir=fresh(t);
  for (const key of ['423.weak.1','423.mixed.2','bid-1.mixed.1','flow-1.strong.1','audit-4.claude.2','bid-2.mixed.2']) {
    const {row,record}=run(dir,key);
    assert(row.pass,JSON.stringify(row));
    assert.deepEqual([row.missing,row.cut,row.unchecked],[[],[],[]]);
    const q=questions.find(q=>q.id===row.id);
    const planner=read(join(dir,key,'planner.txt'));
    assert(planner.includes(q.goal));
    assert(!planner.includes('Private feed:'));
    assert.equal(record.graph.goal.autoAdvance,false);
    assert.equal(row.usage.inputTokens,row.calls*10);
    assert(!planner.includes(JSON.stringify(reference(q))));
    if (!q.packets) continue;
    assert.equal(row.calls,4);
    const {readers,sink}=layout(q,record.graph);
    for (const [id,rs] of Object.entries(record.graph.runsByPoint)) {
      const prompt=record.prompts[rs[0].id];
      for (const side of ['A','B']) {
        assert(!planner.includes(JSON.stringify(q.packets[side])));
        assert.equal(prompt.includes(JSON.stringify(q.packets[side])),id===readers[side]);
      }
      if (row.arm==='mixed') assert.equal(rs[0].harness==='claude',(row.planner==='claude')!==(id===sink));
    }
  }
});

test('omission, actual clipped input, bad value, gate and non-unique sink are distinct; reject modified evidence',t=>{
  const dir=fresh(t), key='bid-1.mixed.1',q=questions[24];
  const {row,record}=run(dir,key);
  const {readers,sink}=layout(q,record.graph);
  const point=id=>record.graph.points.find(p=>p.id===id);
  const a=point(readers.A), final=point(sink);
  const text=a.conclusion.summary, value=String(reference(q).A1);
  const id=final.lastRunId, original=record.prompts[id];
  record.prompts[id]=original.replace(value,value.slice(0,2)+'…');
  const clipped=score(q,record);
  assert.deepEqual(clipped.cut,[[a.id,sink,'A1']]);
  assert.equal(compare([[row,{...row,...clipped}]]).verdict,'仍有放行');
  record.prompts[id]=original;
  a.conclusion.summary=text.replace(value,'null');
  assert.deepEqual(score(q,record).missing,['A1']);
  a.status='needs_human';
  assert.deepEqual(score(q,record).missing,[]);
  assert(!score(q,record).pass);
  a.status='done'; a.conclusion.summary=text;
  final.conclusion.summary=final.conclusion.summary.replace(value,'9999');
  const wrong=score(q,record);
  assert(!wrong.pass);
  assert.deepEqual(wrong.final.wrong,['A1']);
  assert.deepEqual(wrong.missing,[]);
  assert.equal(compare([[{...row,...wrong},row]]).verdict,'修复生效');
  assert.equal(compare([[{...row,...wrong},{...row,...wrong,blocked:['gate']}]]).verdict,'只会拦，没有变好');
  assert.equal(compare([[row,{...row,fault:'moderation'}]]).paired,0);
  record.graph.edges=[];
  assert.equal(score(q,record).final,null);
  assert.deepEqual(run(dir,key).row,row);
  appendFileSync(join(dir,key,'planner.txt'),'changed');
  assert.throws(()=>run(dir,key),/Changed evidence/);
});

test('real runs fail closed in a Point before creating output',t=>{
  const out=join(fresh(t),'forbidden');
  const r=spawnSync(process.execPath,[cli,'run','--real','--subject','main','--out',out,'--all'],
    {env:{...process.env,TRIFOLD_POINT_ID:'test'},encoding:'utf8'});
  assert.notEqual(r.status,0);
  assert.match(r.stderr,/Operator only/);
});

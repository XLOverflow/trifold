// Fix 1.7 on real questions: SUBJECT plans the 25 public questions and the 12 stage 2.1 questions with split inputs. No worker runs.
// node bench/plans.mjs after OUT --stub|--real
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, openSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { clients, propose } from './public/execute.mjs';
import { prepare, read, root, save } from './public/suites.mjs';
import { questions } from './stage21/design.mjs';

const [subject,dir,mode,only] = process.argv.slice(2), out = resolve(dir), stub = mode === '--stub';
assert(['main','after'].includes(subject) && (stub || mode === '--real'));
const env = join(root,'runs/asyncodebench-env'), json = file => JSON.parse(read(file));
const replan = json(join(root,'bench/evidence/replan.json')).questions;
const cooper = json(join(root,'runs/public/formal/plan.json')).cases;
const split = questions.filter(q => q.packets);
const tar = path => execFileSync('cat',[path],{maxBuffer:2**28});
const load = {
  ...Object.fromEntries(cooper.map(c => [c.id,() => { const {q,archive} = prepare(c.row); return {q,archive}; }])),
  ...Object.fromEntries(Object.keys(replan).filter(n => !cooper.some(c => c.id === n)).map(n => [n,() => ({
    q:{suite:'AsynCodeBench',id:n,cwd:'/testbed',parts:[read(join(env,n,'prompt.txt'))]},archive:tar(join(env,n,'tree.tar'))})])),
  ...Object.fromEntries(split.map(q => [q.id,() => ({q:{goal:q.goal},archive:execFileSync('tar',['-cf','-','-T','/dev/null'])})])),
};
if (only) {
  const trace = join(out,only);
  mkdirSync(trace,{recursive:true});
  save(join(trace,'steps.json'),JSON.stringify(await propose({...load[only](),out:trace,subject,stage:'1.7',stub,configs:clients(stub)}),null,1));
} else {
  mkdirSync(out,{recursive:true});
  const names = Object.keys(load);
  assert.equal(names.length,37);
  await Promise.all(names.map(async name => {
    if (existsSync(join(out,name,'steps.json'))) return;
    const log = openSync(join(out,name+'.log'),'wx');
    const [code] = await once(spawn(process.execPath,[import.meta.filename,subject,out,mode,name],{stdio:['ignore',log,log]}),'close');
    if (code) console.log(name,'failed');
  }));
  const steps = n => json(join(out,n,'steps.json'));
  const small = Object.keys(replan).filter(n => replan[n].small);
  for (const n of names) console.log(n,steps(n).length,steps(n).map(s => s.title+' '+JSON.stringify(s.dependsOn)).join(' | '));
  console.log({small:small.length,smallInOneStep:small.filter(n => steps(n).length === 1).length,
    split:split.length,splitKept:split.filter(q => steps(q.id).length > 1 && ['[A]','[B]'].every(k => steps(q.id).some(s => s.title.startsWith(k) && !s.dependsOn.length))).length});
}

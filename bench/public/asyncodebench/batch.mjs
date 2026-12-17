// PLAN.md section 12 on AsynCodeBench, single protocol: node batch.mjs BATCH REPEAT SUBJECT --stub|--real LANES TASK...
// main runs one Claude and Trifold, after runs Trifold only. The solo run goes first: the cap is 3 times the matching solo run.
// Runs with a result are kept. Move a broken run's folder aside and run the same command again.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, openSync, readdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { requireRun } from '../../plan/check.mjs';
import { total } from '../execute.mjs';
import { read, root, save } from '../suites.mjs';
import { release, room } from './disk.mjs';

const [batch,repeat,subject,mode,lanes,...tasks] = process.argv.slice(2), stub = mode === '--stub';
assert(/^[\w-]+$/.test(batch) && ['1','2'].includes(repeat) && ['main','after'].includes(subject) && (stub || mode === '--real') && Number(lanes) >= 1 && tasks.length);
if (!stub) requireRun('0.4',subject);
const parent = join(root,'runs/public-async',(stub ? 'stub-' : '')+batch);
const path = (task,arm,version = subject) => join(parent,[task,arm,version,repeat].join('.'));
const row = dir => JSON.parse(read(join(dir,'row.json')));
let failures = 0, building = Promise.resolve();

// Docker can hang when several harness images build at once, so a run holds this turn until its agent starts.
// A run that ended before any agent started cost nothing and starts again, up to three times.
async function launch(args,out) {
  const before = building, started = () => readdirSync(out).some(f => /^(solo\.|execution|candidate|.*\.args\.json)/.test(f));
  let next;
  building = new Promise(done => { next = done; });
  await before;
  try {
    for (let attempt = 1; ; attempt++) {
      await room();
      const log = openSync(join(out,'job.log'),'wx');
      const child = spawn(process.execPath,args,{stdio:['ignore',log,log]}), closed = once(child,'close');
      let open = true;
      closed.finally(() => { open = false; });
      while (open && !started()) await sleep(2000);
      if (started()) next();
      const [code] = await closed;
      if (started() || attempt === 3) return code;
      renameSync(join(out,'job.log'),join(out,`no-start-${attempt}.log`));
      console.log(out.split('/').at(-1),'no agent started, trying again');
    }
  } finally { next(); }
}

async function one(task,arm) {
  const out = path(task,arm);
  if (existsSync(join(out,'row.json'))) return;
  let cap = null;
  if (arm !== 'claude') {
    const solo = row(path(task,'claude','main'));
    cap = 3*total(solo.usage);
    assert(cap > 0,'Missing matched solo usage: '+task);
  }
  mkdirSync(out,{recursive:true});
  save(join(out,'input.json'),JSON.stringify({task,subject,cap}));
  const command = [process.execPath,join(import.meta.dirname,'worker.mjs'),arm,out,...(stub ? ['--stub'] : [])];
  const code = await launch([join(import.meta.dirname,'run.mjs'),'--task',task,'--protocol','single','--command',JSON.stringify(command)],out);
  const line = read(join(out,'job.log')).split('\n').findLast(l => l.startsWith('{"dir"'));
  if (code !== 0 || !line || !existsSync(join(out,'execution.json'))) {
    failures++;
    return console.log(task,arm,'no result, exit '+code);
  }
  const {dir,resolved,total:dependencies} = JSON.parse(line), {calls,...run} = JSON.parse(read(join(out,'execution.json')));
  // Unfinished work counts as nothing connected, as in CooperBench. The raw score stays visible.
  const missed = run.reason ? dependencies : dependencies-resolved;
  save(join(out,'row.json'),JSON.stringify({...run,repeat:Number(repeat),dir,dependencies,resolved,missed,steps:calls.length},null,1));
  if (run.reason && run.reason !== 'over budget') failures++;
  console.log(task,arm,`missed ${missed}/${dependencies}`,run.reason ?? '',total(run.usage));
}

const arms = subject === 'main' ? ['claude','trifold-claude'] : ['trifold-claude'], queue = [...tasks];
await Promise.all(Array.from({length:Number(lanes)},async () => {
  while (queue.length && failures < 3) {
    const task = queue.shift();
    for (const arm of arms) if (arm === arms[0] || existsSync(join(path(task,arms[0]),'row.json'))) await one(task,arm);
    release(task);
  }
}));
assert(tasks.every(t => arms.every(arm => existsSync(join(path(t,arm),'row.json')))),'Inspect runs without row.json');

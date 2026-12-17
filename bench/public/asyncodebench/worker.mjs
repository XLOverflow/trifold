// One AsynCodeBench worker: the task image's package versions, then the same sandbox as the other benchmarks.
// The harness runs it in a copy of the assigned worktree, prompt on stdin.
//   prepare TASK IMAGE            record the versions once
//   (nothing)                     one Claude specialist, async_private protocol
//   capture | gold TASK           single protocol, no model: freeze the task's input | submit the reference
//   claude | trifold-claude OUT [--stub]   single protocol: one agent, or Trifold with the frozen graph. OUT/input.json holds {task,subject,cap}
//   propose TASK FOLDER|--stub    the version before the fixes plans the frozen input once, into the task's FOLDER
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { requireRun } from '../../plan/check.mjs';
import { clients, execute, propose, schedule } from '../execute.mjs';
import { digest, discard, install, packages, read, root, save, skipped, temp } from '../suites.mjs';

const folder = join(root,'runs/asyncodebench-env');
const [action,target,flag] = process.argv.slice(2), stub = flag === '--stub';
const specOf = name => JSON.parse(read(join(folder,name+'.json')));
const stdin = async () => Buffer.concat(await process.stdin.toArray()).toString();
const finish = usage => console.log(JSON.stringify({type:'result',usage}));
const none = {input_tokens:0,output_tokens:0};

// The official text asks for a commit in a fixed folder. Here the harness commits, and every arm gets its own folder.
const request = (text,cwd) => {
  const ending = 'Commit the completed implementation locally before finishing.';
  assert(text.includes(ending) && text.includes(' in '+cwd+'.'));
  return text.replace(ending,'').replaceAll(cwd,'the current directory').trim();
};
const tree = cwd => execFileSync('git',['archive','--format=tar','HEAD'],{cwd,maxBuffer:2**28});
const files = cwd => execFileSync('git',['ls-tree','-r','HEAD'],{cwd,encoding:'utf8',maxBuffer:2**28});
const question = (name,prompt) => ({suite:'AsynCodeBench',id:name,cwd:'/testbed',parts:[prompt]});

if (action === 'prepare') {
  const index = JSON.parse(read(join(root,'reference/public/AsynCodeBench/manifests/release/v0.4/task_index.json')));
  const name = target, task = index.tasks.find(t => t.task_id === 'asyncodebench:'+name), image = flag;
  assert(task && image);
  const spec = packages({suite:'Commit0',image,cwd:'/testbed'});
  const home = temp();
  try {
    const cwd = join(home,'work');
    mkdirSync(cwd);
    const tar = execFileSync('docker',['run','--rm','--network=none','-w','/testbed','--entrypoint','git',image,'archive','--format=tar',task.source.base_sha],{maxBuffer:2**28,stdio:['ignore','pipe','pipe']});
    execFileSync('tar',['-xf','-'],{cwd,input:tar});
    install(home,cwd,spec,false); // Online once, so that every worker can install offline.
  } finally { discard(home); }
  mkdirSync(folder,{recursive:true});
  save(join(folder,name+'.json'),JSON.stringify({image,...spec},null,1));
} else if (action === 'capture') {
  const cwd = process.cwd(), prompt = request(await stdin(),cwd), out = join(folder,target);
  mkdirSync(out);
  save(join(out,'prompt.txt'),prompt);
  save(join(out,'tree.tar'),tree(cwd));
  save(join(out,'input.sha256'),digest(prompt+'\0'+files(cwd)));
  finish(none);
} else if (action === 'gold') {
  // The commit below the stripped one is the original library. Its implementation replaces the stripped files, tests stay.
  const cwd = process.cwd(), {image} = specOf(target);
  const index = JSON.parse(read(join(root,'reference/public/AsynCodeBench/manifests/release/v0.4/task_index.json')));
  const base = index.tasks.find(t => t.task_id === 'asyncodebench:'+target).source.base_sha;
  const home = temp();
  try {
    execFileSync('tar',['-xf','-'],{cwd:home,input:execFileSync('docker',['run','--rm','--network=none','-w','/testbed','--entrypoint','git',image,
      'archive','--format=tar',base+'~1'],{maxBuffer:2**28,stdio:['ignore','pipe','pipe']})});
    const changed = execFileSync('docker',['run','--rm','--network=none','-w','/testbed','--entrypoint','git',image,'diff','--no-renames','--diff-filter=AM','--name-only',base,base+'~1'],
      {encoding:'utf8',stdio:['ignore','pipe','pipe']}).split('\n').filter(f => f.endsWith('.py') && !skipped(f));
    assert(changed.length);
    for (const f of changed) execFileSync('cp',[join(home,f),join(cwd,f)]);
  } finally { discard(home); }
  finish(none);
} else if (action === 'propose') {
  const out = join(folder,target), trace = join(out,stub ? 'plan-stub' : flag);
  assert(/^(--stub|plan[\w-]*)$/.test(flag));
  mkdirSync(trace);
  const steps = await propose({q:question(target,read(join(out,'prompt.txt'))),archive:execFileSync('cat',[join(out,'tree.tar')],{maxBuffer:2**28}),
    spec:specOf(target),out:trace,subject:'main',stage:'0.4',stub,configs:clients(stub)});
  save(join(trace,'steps.json'),JSON.stringify(steps,null,1));
} else if (action) {
  const out = target, {task,subject,cap} = JSON.parse(read(join(out,'input.json'))), cwd = process.cwd(), frozen = join(folder,task);
  const prompt = request(await stdin(),cwd), q = question(task,prompt);
  assert.equal(digest(prompt+'\0'+files(cwd)),read(join(frozen,'input.sha256')),'Task input changed');
  const steps = JSON.parse(read(join(frozen,stub ? 'plan-stub' : 'plan','steps.json')));
  const job = schedule(q,steps,'0.4').find(j => j.arm === action && j.repeat === 1);
  assert(job);
  const {patch,calls,reason,unmeasured,usage} = await execute({job,cap,q,archive:tree(cwd),spec:specOf(task),out,subject,stage:'0.4',stub,configs:clients(stub)});
  save(join(out,'candidate.patch'),patch);
  save(join(out,'execution.json'),JSON.stringify({task,arm:action,subject,stub,cap,reason,unmeasured,usage,calls},null,1));
  if (patch) execFileSync('git',['apply','-'],{cwd,input:patch});
  finish({input_tokens:usage.inputTokens ?? 0,output_tokens:usage.outputTokens ?? 0});
} else {
  const stage = '0.4-probe', subject = 'main';
  requireRun(stage,subject);
  const spec = specOf(process.env.BENCH_TASK), cwd = process.cwd();
  const {claude} = clients(false), home = temp();
  let code = 1;
  try {
    appendFileSync(join(cwd,'.git/info/exclude'),'*.egg-info/\n__pycache__/\n.pytest_cache/\n');
    const grant = install(home,cwd,spec);
    symlinkSync(join(root,'bench/public/agent.mjs'),join(home,'claude'));
    const out = join(home,'trace');
    mkdirSync(out);
    const child = spawn(join(home,'claude'),['-p','--output-format','stream-json','--verbose','--model',claude.model,'--effort','high'],{cwd,stdio:'inherit',
      env:{HOME:home,PATH:join(grant.env,'bin')+':'+join(root,'bench/no-keychain')+':'+process.env.PATH,CLAUDE_CONFIG_DIR:claude.dir,
        PUBLIC_MODE:'real',PUBLIC_STAGE:stage,PUBLIC_SUBJECT:subject,PUBLIC_OUT:out,PUBLIC_ENV:JSON.stringify(grant),PUBLIC_CLAUDE_BIN:claude.bin}});
    [code] = await once(child,'close');
  } finally { if (existsSync(home)) discard(home); }
  process.exitCode = code ?? 1;
}

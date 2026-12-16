// One Claude worker of the AsynCodeBench harness: the task image's package versions, then the same sandbox as the other benchmarks.
// `node worker.mjs prepare TASK` records the versions once. The harness runs `node worker.mjs` in a copy of the assigned worktree.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { requireRun } from '../../plan/check.mjs';
import { clients } from '../execute.mjs';
import { discard, install, packages, read, root, save, temp } from '../suites.mjs';

const folder = join(root,'runs/asyncodebench-env'), stage = '0.4-probe', subject = 'main';
if (process.argv[2] === 'prepare') {
  const index = JSON.parse(read(join(root,'reference/public/AsynCodeBench/manifests/release/v0.4/task_index.json')));
  const name = process.argv[3], task = index.tasks.find(t => t.task_id === 'asyncodebench:'+name), image = process.argv[4];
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
} else {
  requireRun(stage,subject);
  const spec = JSON.parse(read(join(folder,process.env.BENCH_TASK+'.json'))), cwd = process.cwd();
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

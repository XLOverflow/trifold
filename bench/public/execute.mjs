import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { accessSync, constants, existsSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { open, close } from '../lane.mjs';
import { requireRun } from '../plan/check.mjs';
import { parseCodexStreamLine, parseClaudeStreamLine } from '../../subjects/main/server/src/harnesses/parsers.ts';
import { read, root, save, temp, workspace } from './suites.mjs';

const agent = join(import.meta.dirname,'agent.mjs');
const keys = ['inputTokens','cachedInputTokens','cacheWriteTokens','outputTokens'];
export function usage(rows) {
  return Object.fromEntries(keys.map(k => [k, rows.length && rows.every(r => Number.isSafeInteger(r?.[k]) && r[k]>=0)
    ? rows.reduce((n,r) => n+r[k],0) : null]));
}
export const total = u => u.inputTokens == null || u.outputTokens == null ? null : u.inputTokens+u.outputTokens;

export function schedule(q, reverse) {
  const rules = 'Work only in this directory. Edit the implementation, leave tests unchanged. No network or version control. Summarize changes and remaining work.';
  const brief = rules+'\n'+q.parts.join('\n\n');
  const prompts = q.suite === 'Commit0'
    ? [rules+'\n'+q.parts[0],brief]
    : [rules+'\nImplement the first feature.\n'+q.parts[0],
       brief+'\nImplement the second feature and preserve the first in the same tree.'];
  const jobs = [];
  for (const repeat of [1,2]) {
    for (const h of ['codex','claude']) jobs.push({repeat,arm:h,steps:[{h,prompt:brief}]});
    for (const arm of ['trifold-codex','trifold-claude','mixed']) {
      const roles = arm === 'mixed' ? (reverse ? ['claude','codex'] : ['codex','claude']) : Array(2).fill(arm.slice(8));
      jobs.push({repeat,arm,steps:roles.map((h,i) => ({h,prompt:prompts[i],dependsOn:i ? [0] : []}))});
    }
  }
  return jobs;
}

export function clients(stub) {
  accessSync(agent,constants.X_OK);
  if (stub) return {codex:{model:'default'},claude:{model:'default'}};
  const preflight = JSON.parse(read(join(root,'runs/preflight.json')));
  const clients = {};
  for (const h of ['codex','claude']) {
    const dir = realpathSync(process.env['BENCH_'+h.toUpperCase()+'_DIR']);
    const bin = realpathSync(execFileSync('which',[h],{encoding:'utf8'}).trim());
    const {model,version,high,isolated,sentinel} = preflight[h === 'codex' ? 'strong' : h];
    assert(high && isolated && sentinel === 'denied' && model && model !== 'default');
    for (const file of ['settings.json','hooks.json','config.toml','AGENTS.md','CLAUDE.md','rules','agents'])
      assert(!existsSync(join(dir,file)),'Dedicated login directories required');
    assert(![process.env.HOME, join(process.env.HOME,'.'+h),process.env.CODEX_HOME,process.env.CLAUDE_CONFIG_DIR]
      .some(p => p && existsSync(p) && realpathSync(p) === dir));
    clients[h] = {bin,dir,model,version};
  }
  const grant = dirname(dirname(clients.codex.bin));
  for (const path of [root,clients.codex.dir,clients.claude.dir])
    assert(grant !== sep && path !== grant && !path.startsWith(grant+sep),'Broad install grant');
  return clients;
}

// Solo arms launch the native CLI directly. Only the other three go through Trifold.
async function solo({h,prompt},model,cwd,trace) {
  const args = h === 'codex' ? ['exec','-m',model,'-c','model_reasoning_effort="high"','-c','approval_policy="never"',
    '--skip-git-repo-check','--json','-C',cwd,'-'] :
    ['-p','--output-format','stream-json','--verbose','--model',model,'--effort','high','--include-partial-messages'];
  const child = spawn(agent,args,{cwd,detached:true,stdio:['pipe','ignore','inherit']});
  const timer = setTimeout(() => process.kill(-child.pid,'SIGKILL'),1_800_000);
  child.stdin.on('error',e => { if (e.code !== 'EPIPE') throw e; });
  child.stdin.end(prompt);
  let code;
  try { [code] = await once(child,'close'); } finally { clearTimeout(timer); }
  const parse = h === 'codex' ? parseCodexStreamLine : parseClaudeStreamLine;
  const frames = existsSync(trace+'.jsonl') ? read(trace+'.jsonl').trim().split('\n').map(line => parse(line)) : [];
  const counts = frames.map(f => f.usage).filter(Boolean);
  const error = frames.find(f => f.failure)?.failure;
  const ok = code === 0 && !error && frames.some(f => f.finalMessage?.trim());
  return {status:ok ? 'done' : 'failed',code,error,usage:usage(h === 'claude' ? counts : counts.slice(-1))};
}

export async function execute({job,archive,q,out,subject,stage,stub,configs,cap}) {
  if (!stub) {
    assert(!process.env.TRIFOLD_POINT_ID && !process.env.TRIFOLD_RUN_ID,'Operator only');
    requireRun(stage,subject);
  }
  const home = temp(), original = {...process.env};
  const listeners = ['exit','SIGINT','SIGTERM'].map(name => [name,process.listeners(name)]);
  let app;
  try {
    const work = workspace(home,archive,q.src);
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env,{HOME:home,PATH:join(root,'bench/no-keychain')+':'+original.PATH,
      CODEX_HOME:configs.codex.dir ?? home, CLAUDE_CONFIG_DIR:configs.claude.dir ?? home,
      PUBLIC_MODE:stub ? 'stub' : 'real',PUBLIC_STAGE:stage,PUBLIC_SUBJECT:subject,
      TRIFOLD_CODEX_BIN:agent,TRIFOLD_CLAUDE_BIN:agent,TRIFOLD_DATA_DIR:join(home,'data')});
    const ids = [], calls = [];
    if (job.steps.length > 1) {
      app = await open(subject);
      const {store} = app;
      if (stub && process.platform !== 'darwin') store.updateSettings({permissionMode:'full-access'});
      const goalId = store.createGoal({cwd:work.cwd,title:'Implement the requested changes',maxAutoSpawns:0}).id;
      const taskId = store.createTask({goalId,title:'Implementation'}).id;
      for (const {h,prompt,dependsOn} of job.steps) {
        ids.push(store.createPoint({goalId,taskId,harness:h,model:configs[h].model,prompt,
          title:'Step '+(ids.length+1),dependsOn:dependsOn.map(i => ids[i]),lockedByHuman:true}).point.id);
      }
    }
    let reason = null;
    for (const [i,step] of job.steps.entries()) {
      const {h} = step, {bin,model,version} = configs[h], trace = join(out,String(i));
      Object.assign(process.env,{PUBLIC_HARNESS:h,PUBLIC_BIN:bin ?? '',PUBLIC_TRACE:trace});
      if (!stub) {
        requireRun(stage,subject);
        assert.equal(execFileSync(agent,['--version'],{cwd:work.cwd,encoding:'utf8',timeout:15000}).trim(),version);
      }
      let call;
      if (!app) call = await solo(step,model,work.cwd,trace);
      else {
        const {store,runner} = app, pointId = ids[i];
        const started = await runner.startPointRun({pointId,mode:'auto',effort:'high'});
        const deadline = Date.now()+1_800_000;
        while (runner.getLiveRunIds().length) {
          if (Date.now() >= deadline) { await runner.stopPointRun(pointId); reason = 'timeout'; break; }
          await sleep(stub ? 10 : 300);
        }
        const run = store.getRun(started.run.id), point = store.getPoint(pointId);
        save(trace+'.events.jsonl',read(run.eventsPath));
        call = {pointId,runId:run.id,status:point.status,runStatus:run.status,error:run.error,
          strategy:run.sessionStrategy,usage:usage([run.usage])};
        if (run.status !== 'done') reason ??= 'run failed';
      }
      calls.push({...call,h,model,version,effort:'high'});
      const tokens = total(usage(calls.map(c => c.usage)));
      if (call.status !== 'done') reason ??= 'agent failed';
      if (tokens == null) reason ??= 'unknown token total';
      if (cap != null && tokens > cap) reason ??= 'over budget';
      if (reason) break;
    }
    return {patch:work.patch(),calls,reason,usage:usage(calls.map(c => c.usage))};
  } finally {
    try { if (app) await close(app); }
    finally {
      // startServer installs process-wide shutdown handlers even after close().
      for (const [name,before] of listeners) for (const fn of process.listeners(name))
        if (!before.includes(fn)) process.off(name,fn);
      for (const key of Object.keys(process.env)) delete process.env[key];
      Object.assign(process.env,original);
      rmSync(home,{recursive:true,force:true});
    }
  }
}

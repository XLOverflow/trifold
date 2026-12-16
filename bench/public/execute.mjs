import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { accessSync, appendFileSync, chmodSync, constants, existsSync, mkdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { open, close } from '../lane.mjs';
import { requireRun } from '../plan/check.mjs';
import { applyGraphPatch } from '../../subjects/main/server/src/core/graph.ts';
import { parseCodexStreamLine, parseClaudeStreamLine } from '../../subjects/main/server/src/harnesses/parsers.ts';
import { install, read, root, save, temp, workspace } from './suites.mjs';

const agent = join(import.meta.dirname,'agent.mjs');
const keys = ['inputTokens','cachedInputTokens','cacheWriteTokens','outputTokens'];
export function usage(rows) {
  return Object.fromEntries(keys.map(k => [k, rows.length && rows.every(r => Number.isSafeInteger(r?.[k]) && r[k]>=0)
    ? rows.reduce((n,r) => n+r[k],0) : null]));
}
export const total = u => u.inputTokens == null || u.outputTokens == null ? null : u.inputTokens+u.outputTokens;

const rules = 'Work only in this directory. Edit the implementation, leave tests unchanged. No network or version control. '+
  'Dependencies are installed: run tests with `python -m pytest`. Summarize changes and remaining work.';
export const brief = q => rules+'\n'+q.parts.join('\n\n');

// steps is the graph the planner of the version before the fixes proposed. Every Trifold arm runs the same one.
export function schedule(q, reverse, steps, stage) {
  if (stage === '0.4-screen') return [{repeat:1,arm:'claude',steps:[{h:'claude',prompt:brief(q)}]}];
  assert(['0.4','0.4-probe'].includes(stage));
  assert(steps?.length >= 2 && steps.every((s,i) => s.title && s.prompt && s.dependsOn.every(d => d < i)),'Missing frozen graph: '+q.id);
  if (stage === '0.4-probe') return [
    {repeat:1,arm:'coop-claude',steps:q.parts.map(prompt => ({h:'claude',prompt,peer:true}))},
    {repeat:1,arm:'trifold-claude',steps:steps.map(s => ({...s,h:'claude'}))}];
  const jobs = [];
  for (const repeat of [1,2]) {
    for (const h of ['codex','claude']) jobs.push({repeat,arm:h,steps:[{h,prompt:brief(q)}]});
    for (const arm of ['trifold-codex','trifold-claude','mixed']) {
      const roles = arm === 'mixed' ? (reverse ? ['claude','codex'] : ['codex','claude']) : Array(2).fill(arm.slice(8));
      jobs.push({repeat,arm,steps:steps.map((s,i) => ({...s,h:roles[i%2]}))});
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

const limit = 3_600_000;

// Solo arms launch the native CLI directly. Only the other three go through Trifold.
async function solo({h,prompt},model,cwd,out,extra = {}) {
  const args = h === 'codex' ? ['exec','-m',model,'-c','model_reasoning_effort="high"','-c','approval_policy="never"',
    '--skip-git-repo-check','--json','-C',cwd,'-'] :
    ['-p','--output-format','stream-json','--verbose','--model',model,'--effort','high','--include-partial-messages'];
  const trace = join(out,extra.PUBLIC_NAME ?? 'solo');
  const child = spawn(process.env['TRIFOLD_'+h.toUpperCase()+'_BIN'],args,{cwd,env:{...process.env,...extra},detached:true,stdio:['pipe','ignore','inherit']});
  const timer = setTimeout(() => process.kill(-child.pid,'SIGKILL'),limit);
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

// Isolated home, CLI shims and environment for one job or one planning call.
async function isolated({archive,q,spec,out,subject,stage,stub,configs},work) {
  if (!stub) {
    assert(!process.env.TRIFOLD_POINT_ID && !process.env.TRIFOLD_RUN_ID,'Operator only');
    requireRun(stage,subject);
  }
  const home = temp(), original = {...process.env};
  const listeners = ['exit','SIGINT','SIGTERM'].map(name => [name,process.listeners(name)]);
  let app;
  try {
    let grant = null;
    const tree = workspace(home,archive,q.src,cwd => { if (spec) grant = install(home,cwd,spec); });
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env,{HOME:home,PATH:(grant ? join(grant.env,'bin')+':' : '')+join(root,'bench/no-keychain')+':'+original.PATH,
      CODEX_HOME:configs.codex.dir ?? home, CLAUDE_CONFIG_DIR:configs.claude.dir ?? home,
      PUBLIC_MODE:stub ? 'stub' : 'real',PUBLIC_STAGE:stage,PUBLIC_SUBJECT:subject,PUBLIC_OUT:out,PUBLIC_ENV:JSON.stringify(grant),
      TRIFOLD_DATA_DIR:join(home,'data')});
    for (const h of ['codex','claude']) {
      symlinkSync(agent,join(home,h));
      process.env['TRIFOLD_'+h.toUpperCase()+'_BIN'] = join(home,h);
      process.env['PUBLIC_'+h.toUpperCase()+'_BIN'] = configs[h].bin ?? '';
      if (!stub) assert.equal(execFileSync(join(home,h),['--version'],{cwd:tree.cwd,encoding:'utf8',timeout:30000}).trim(),configs[h].version);
    }
    const start = async () => {
      app = await open(subject);
      if (stub && process.platform !== 'darwin') app.store.updateSettings({permissionMode:'full-access'});
      return app;
    };
    return await work(tree,start);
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

const goal = (q,cwd) => ({cwd,title:'Implement the requested changes',description:brief(q),maxAutoSpawns:0});

// The planner sees what a user would give it: the request and the list of source files.
export function propose({q,archive,...rest}) {
  return isolated({q,archive,...rest},async (tree,start) => {
    const {store,runner} = await start();
    store.updateSettings({defaultModels:{codex:rest.configs.codex.model}});
    const goalId = store.createGoal(goal(q,tree.cwd)).id;
    const files = tree.git(['ls-files','--',q.src ?? '.']).split('\n').filter(f => /\.py$/.test(f) && !/(^|\/)(tests?|docs|examples)\//.test(f));
    const {ops} = await runner.planGraph({goalId,harness:'codex',
      instruction:'Plan this Goal as at least two Points that agents carry out in the same directory. Source files:\n'+files.slice(0,400).join('\n')});
    const {createdPointIds} = applyGraphPatch(store,goalId,ops);
    const points = createdPointIds.map(id => store.getPoint(id)), edges = store.listEdges(goalId);
    const tasks = [...new Set(points.map(p => p.taskId))];
    // Topological order, so a step only names earlier steps.
    const order = [];
    while (order.length < points.length) order.push(points.find(p => !order.includes(p) &&
      edges.every(e => e.toPointId !== p.id || order.some(o => o.id === e.fromPointId))));
    return order.map(p => ({title:p.title,prompt:p.prompt,task:tasks.indexOf(p.taskId),
      dependsOn:edges.filter(e => e.toPointId === p.id).map(e => order.findIndex(o => o.id === e.fromPointId)).sort()}));
  });
}

// CooperBench's own two-agent setting with git: one copy of the code per agent, its prompt, its messaging commands and a shared remote.
// Only the transport differs: a locked file instead of Redis, so the sandbox can keep every port closed.
function peers(home,{q,archive,spec}) {
  const shared = join(home,'shared'), remote = join(shared,'team.git'), names = ['agent1','agent2'];
  mkdirSync(shared);
  const git = (cwd,...args) => execFileSync('git',args,{cwd,stdio:'pipe',env:{PATH:process.env.PATH,HOME:home}});
  git(home,'init','-q','--bare',remote);
  return names.map((name,i) => {
    const own = join(home,name);
    mkdirSync(own);
    let grant = null;
    const {cwd} = workspace(own,archive,q.src,dir => { if (spec) grant = install(own,dir,spec); });
    git(cwd,'init','-q','-b',name);
    git(cwd,'config','user.email','agent@cooperbench.local');
    git(cwd,'config','user.name',name);
    git(cwd,'remote','add','team',remote);
    mkdirSync(join(cwd,'.git/info'),{recursive:true});
    appendFileSync(join(cwd,'.git/info/exclude'),'*.egg-info/\n__pycache__/\npatch.txt\n');
    if (i === 0) { git(cwd,'add','-A'); git(cwd,'commit','-qm','base'); git(cwd,'push','-q','team','HEAD:refs/heads/main'); }
    else { git(cwd,'fetch','-q','team'); git(cwd,'reset','-q','--mixed','team/main'); }
    git(cwd,'push','-qu','team',name);
    const bin = join(shared,'bin-'+name);
    mkdirSync(bin);
    for (const command of ['send','recv','broadcast','peek','agents']) {
      save(join(bin,'coop-'+command),`#!/bin/sh\nexec python3 ${JSON.stringify(join(shared,'coop.py'))} ${name} ${command} "$@"\n`);
      chmodSync(join(bin,'coop-'+command),0o755);
    }
    if (i === 0) save(join(shared,'coop.py'),read(join(import.meta.dirname,'coop.py')));
    const text = execFileSync('python3',['-I','-c','import runpy,sys; m=runpy.run_path(sys.argv[1]); sys.stdout.write(m["build_instruction"](sys.stdin.read(),agents=["agent1","agent2"],agent_id=sys.argv[2],git_enabled=True))',
      join(root,'reference/public/CooperBench/src/cooperbench/agents/_coop/prompt.py'),name],{input:q.parts[i],encoding:'utf8'});
    return {cwd,prompt:text.replaceAll('/workspace/repo',cwd)+'\n\nDependencies are installed: run tests with `python -m pytest`. No internet access.',
      env:{PUBLIC_NAME:name,PATH:bin+':'+(grant ? join(grant.env,'bin')+':' : '')+process.env.PATH,PUBLIC_ENV:JSON.stringify(grant && {...grant,shared:[shared]})}};
  });
}

export function execute({job,cap,...rest}) {
  const {q,out,stub,configs} = rest;
  return isolated(rest,async (tree,start) => {
    let calls = [], reason = null, patches;
    // A stopped or failed run may report no counters. Say how many, never count them as zero silently.
    const measured = () => calls.filter(c => total(c.usage) != null), spent = () => total(usage(measured().map(c => c.usage)));
    if (job.steps.length === 1) {
      const [step] = job.steps, {model,version} = configs[step.h];
      calls = [{...await solo(step,model,tree.cwd,out),h:step.h,model,version,effort:'high'}];
      if (calls[0].status !== 'done') reason = 'agent failed';
    } else if (job.steps[0].peer) {
      const agents = peers(process.env.HOME,rest);
      calls = await Promise.all(job.steps.map(async ({h},i) => {
        const {model,version} = configs[h], {cwd,prompt,env} = agents[i];
        return {...await solo({h,prompt},model,cwd,out,env),step:i,h,model,version,effort:'high'};
      }));
      // Official rule: only the diff an agent wrote to patch.txt counts.
      patches = agents.map(({cwd}) => existsSync(join(cwd,'patch.txt')) ? read(join(cwd,'patch.txt')) : '');
      if (calls.some(c => c.status !== 'done')) reason = 'agent failed';
    } else {
      const {store,runner} = await start();
      const goalId = store.createGoal(goal(q,tree.cwd)).id, tasks = new Map(), ids = [];
      for (const {h,title,prompt,task,dependsOn} of job.steps) {
        if (!tasks.has(task)) tasks.set(task,store.createTask({goalId,title:'Part '+(tasks.size+1)}).id);
        ids.push(store.createPoint({goalId,taskId:tasks.get(task),harness:h,model:configs[h].model,prompt,title,
          dependsOn:dependsOn.map(i => ids[i]),lockedByHuman:true}).point.id);
      }
      // The product's own scheduler decides what runs side by side.
      store.updateGoal(goalId,{autoAdvance:true});
      let paused;
      const deadline = Date.now()+3*limit;
      const collect = () => {
        calls = ids.flatMap((pointId,i) => store.listRunsForPoint(pointId).filter(r => r.status !== 'running').map(run => {
          const {h} = job.steps[i], {model,version} = configs[h];
          return {pointId,step:i,runId:run.id,status:store.getPoint(pointId).status,runStatus:run.status,error:run.error,startedAt:run.startedAt,
            endedAt:run.endedAt,strategy:run.sessionStrategy,usage:usage([run.usage]),h,model,version,effort:'high'};
        }));
      };
      while (!reason) {
        ({pausedReason:paused} = await runner.maybeAutoAdvance(goalId));
        const live = runner.getLiveRunIds();
        collect();
        const points = ids.map(id => store.getPoint(id));
        if (calls.some(c => c.runStatus !== 'done')) reason = 'run failed';
        else if (cap != null && calls.length && spent() > cap) reason = 'over budget';
        else if (Date.now() >= deadline) reason = 'timeout';
        else if (!live.length) {
          if (points.every(p => p.status === 'done')) break;
          // A run may have ended between the two reads, so only a second quiet look counts.
          await sleep(500);
          ({pausedReason:paused} = await runner.maybeAutoAdvance(goalId));
          if (!runner.getLiveRunIds().length && ids.some(id => store.getPoint(id).status !== 'done'))
            reason = 'stuck: '+(paused ?? ids.map(id => store.getPoint(id).status).join(','));
        }
        if (!reason) await sleep(stub ? 20 : 500);
      }
      store.updateGoal(goalId,{autoAdvance:false});
      await Promise.all(ids.map(id => runner.stopPointRun(id)));
      collect();
      for (const c of calls) { const run = store.getRun(c.runId); if (existsSync(run.eventsPath)) save(join(out,c.runId+'.events.jsonl'),read(run.eventsPath)); }
    }
    const unmeasured = calls.length-measured().length;
    if (unmeasured) reason ??= 'unknown token total';
    return {patch:tree.patch(),patches,calls,reason,unmeasured,usage:usage(measured().map(c => c.usage))};
  });
}

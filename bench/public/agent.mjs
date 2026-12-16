#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { isolatedArgs } from '../handoff/agent.mjs';
import { requireRun } from '../plan/check.mjs';

const {PUBLIC_MODE:mode, PUBLIC_OUT:dir, PUBLIC_ENV, PUBLIC_STAGE:stage, PUBLIC_SUBJECT:subject,
  TRIFOLD_RUN_ID, PUBLIC_NAME, HOME, PATH, CODEX_HOME, CLAUDE_CONFIG_DIR} = process.env;
// Points run side by side, so the launcher's name says which CLI this is and the Run says whose trace.
const h = basename(process.argv[1]), bin = process.env['PUBLIC_'+h.toUpperCase()+'_BIN'];
const trace = join(dir,TRIFOLD_RUN_ID ?? PUBLIC_NAME ?? 'solo'), grant = JSON.parse(PUBLIC_ENV ?? 'null');
assert(['stub','real'].includes(mode) && ['claude','codex'].includes(h));
if (mode === 'real') requireRun(stage,subject);
const flags = process.argv.slice(2);
const planning = flags.includes('sandbox_mode="read-only"');
const probe = flags.includes('--version') || flags.includes('--input-format');
const prompt = readFileSync(0,'utf8');
if (!probe) writeFileSync(trace+'.txt',prompt,{flag:'wx'});
const claude = h === 'claude';

function output(data) {
  if (!probe) appendFileSync(trace+'.jsonl',data);
  process.stdout.write(data);
}

if (mode === 'stub') {
  const emit = row => output(JSON.stringify(row)+'\n');
  if (flags.includes('--version')) console.log(claude ? '2.1.314' : 'codex-cli stub');
  else if (probe) emit({type:'control_response',response:{response:{
    effective:JSON.parse(flags[flags.indexOf('--settings')+1])}}});
  else {
    const id = randomUUID();
    // A visible edit, never a solution or a lookup of the hidden tests.
    if (!planning) appendFileSync(PUBLIC_NAME ? `stub-${PUBLIC_NAME}.txt` : 'stub.txt', h+'\n');
    if (PUBLIC_NAME) execFileSync('sh',['-c',`coop-broadcast hi; coop-recv; git add -A; git commit -qm work; git push -q team ${PUBLIC_NAME}; git diff team/main..HEAD > patch.txt`]);
    const text = planning ? JSON.stringify({summary:'stub',ops:[{op:'create_task',tempId:'t',title:'Build'},
      ...['a','b'].map(k => ({op:'create_point',taskId:'t',tempId:k,title:k,prompt:'Do '+k})),
      {op:'create_point',taskId:'t',title:'c',prompt:'Join',dependsOn:['a','b']}]}) : 'Wrote a marker.';
    if (claude) {
      emit({type:'system',subtype:'init',session_id:id});
      emit({type:'result',result:text,usage:{input_tokens:6,cache_read_input_tokens:3,cache_creation_input_tokens:1,output_tokens:2}});
    } else {
      emit({type:'thread.started',thread_id:id});
      emit({type:'item.completed',item:{type:'agent_message',text}});
      emit({type:'turn.completed',usage:{input_tokens:10,cached_input_tokens:3,cache_write_input_tokens:1,output_tokens:2}});
    }
  }
} else {
  const args = isolatedArgs(h,flags,!claude,dirname(dirname(bin)));
  if (!probe && claude) {
    const tools = ['Read','Glob','Grep','Edit','Write'];
    args[args.indexOf('--tools')+1] = [...tools,'Bash'].join(',');
    // The sandbox is the limit for commands. Asking would only refuse ordinary ones, since nobody can answer.
    args.push('--allowedTools','Bash',...tools.map(t => t+'(./**)'));
    // Shell commands may run the tests, and reach neither the network, the answers nor a login.
    const settings = JSON.stringify({disableAllHooks:true,permissions:{blockWritesOutsideWorkingDirectories:true},sandbox:{
      enabled:true,failIfUnavailable:true,allowUnsandboxedCommands:false,autoAllowBashIfSandboxed:true,allowAppleEvents:false,
      network:{allowedDomains:[],allowLocalBinding:false},
      filesystem:{denyRead:['//Users','//Volumes','//private/tmp','//private/var/folders'],
        allowRead:[process.cwd(),grant.env,grant.tmp,grant.python,...(grant.shared ?? [])],allowWrite:[grant.tmp,...(grant.shared ?? [])]}}});
    const at = args.indexOf('--settings');
    if (at < 0) args.push('--settings',settings); else args[at+1] = settings;
  } else if (!probe) {
    const index = args.findIndex(a => a.startsWith('permissions='));
    assert(args[index]?.includes('":workspace_roots"="read"'));
    if (!planning) args[index] = args[index].replace('":workspace_roots"="read"','":workspace_roots"="write"'+
      [[grant.env,'read'],[grant.python,'read'],[grant.tmp,'write'],...(grant.shared ?? []).map(path => [path,'write'])].map(([path,mode]) => ','+JSON.stringify(path)+'="'+mode+'"').join(''));
  }
  if (!probe) writeFileSync(trace+'.args.json',JSON.stringify(args),{flag:'wx'});
  const child = spawn(bin,args,{env:{HOME:grant?.tmp ?? HOME,PATH,...(grant && {TMPDIR:grant.tmp}),...(claude ? {CLAUDE_CONFIG_DIR,SHELL:'/bin/zsh',...(grant && {CLAUDE_CODE_TMPDIR:grant.tmp})} : {CODEX_HOME})}});
  child.stdin.on('error',e => { if (e.code !== 'EPIPE') throw e; });
  child.stdin.end(prompt);
  child.stdout.on('data',output);
  child.stderr.on('data',data => {
    if (!probe) appendFileSync(trace+'.stderr',data);
    process.stderr.write(data);
  });
  child.once('close',code => { process.exitCode = code ?? 1; });
}

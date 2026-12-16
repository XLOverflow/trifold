#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isolatedArgs } from '../handoff/agent.mjs';
import { requireRun } from '../plan/check.mjs';

const {PUBLIC_MODE:mode, PUBLIC_HARNESS:h, PUBLIC_TRACE:trace, PUBLIC_BIN:bin,
  PUBLIC_STAGE:stage, PUBLIC_SUBJECT:subject, HOME, PATH, CODEX_HOME, CLAUDE_CONFIG_DIR} = process.env;
assert(['stub','real'].includes(mode) && ['claude','codex'].includes(h));
if (mode === 'real') requireRun(stage,subject);
const flags = process.argv.slice(2);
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
    appendFileSync('stub.txt', h+'\n');
    const text = 'Wrote a marker.';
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
    args[args.indexOf('--tools')+1] = tools.join(',');
    args.push('--allowedTools',...tools.map(t => t+'(./**)'));
  } else if (!probe) {
    const index = args.findIndex(a => a.startsWith('permissions='));
    assert(args[index]?.includes('":workspace_roots"="read"'));
    args[index] = args[index].replace('":workspace_roots"="read"','":workspace_roots"="write"');
  }
  if (!probe) writeFileSync(trace+'.args.json',JSON.stringify(args),{flag:'wx'});
  const child = spawn(bin,args,{env:{HOME,PATH,...(claude ? {CLAUDE_CONFIG_DIR} : {CODEX_HOME})}});
  child.stdin.on('error',e => { if (e.code !== 'EPIPE') throw e; });
  child.stdin.end(prompt);
  child.stdout.on('data',output);
  child.stderr.on('data',data => {
    if (!probe) appendFileSync(trace+'.stderr',data);
    process.stderr.write(data);
  });
  child.once('close',code => { process.exitCode = code ?? 1; });
}

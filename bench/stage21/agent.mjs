#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { isolatedArgs } from '../handoff/agent.mjs';
import { requireRun } from '../plan/check.mjs';

const { MODE, OUT, HOME, PATH, CODEX_HOME, CLAUDE_CONFIG_DIR, TRIFOLD_POINT_ID:point, TRIFOLD_RUN_ID:run } = process.env;
const h=basename(process.argv[1]), claude=h==='claude';
assert(['codex','claude'].includes(h) && ['stub','real'].includes(MODE));
if (MODE==='real') requireRun('2.1',process.env.SUBJECT);
const flags=process.argv.slice(2);
const probe=flags.includes('--version') || flags.includes('--input-format');
const trace=join(OUT,run??'planner');
const inbox=point && join(HOME,point);
const input=inbox && existsSync(inbox) ? readFileSync(inbox,'utf8') : '';
const investigate=input==='files';
let prompt=readFileSync(0,'utf8');
if (input && !investigate && !probe) prompt+='\nPrivate feed: '+input+'\n';
if (!probe) writeFileSync(trace+'.txt',prompt,{flag:'wx'});
function output(data) {
  if (!probe) appendFileSync(trace+'.jsonl',data);
  process.stdout.write(data);
}
if (MODE==='stub') {
  const {fake}=await import('./stub.mjs');
  fake({claude,flags,prompt,output,planning:!run,investigate});
} else {
  const bin=process.env[h.toUpperCase()+'_BIN'];
  // Claude's planner already sets these. isolatedArgs supplies the same restrictions once.
  if (claude && !run && !probe) {
    const i=flags.indexOf('--tools');
    if (i>=0) flags.splice(i,2);
    for (const f of ['--strict-mcp-config','--disable-slash-commands']) if (flags.includes(f)) flags.splice(flags.indexOf(f),1);
  }
  const args=isolatedArgs(h,flags,investigate,dirname(dirname(bin)));
  if (!probe) {
    assert(claude ? args[args.indexOf('--effort')+1]==='high' : args.includes('model_reasoning_effort="high"'));
    assert.equal(args[args.indexOf(claude?'--model':'-m')+1],process.env[h.toUpperCase()+'_MODEL']);
    writeFileSync(trace+'.args.json',JSON.stringify(args),{flag:'wx'});
  }
  const child=spawn(bin,args,{env:{HOME,PATH,...(claude?{CLAUDE_CONFIG_DIR}:{CODEX_HOME})}});
  child.stdin.on('error',e=>{if (e.code!=='EPIPE') throw e;});
  child.stdin.end(prompt);
  child.stdout.on('data',output);
  child.stderr.on('data',data=>{
    if (!probe) appendFileSync(trace+'.stderr',data);
    process.stderr.write(data);
  });
  child.once('close',code=>{process.exitCode=code??1;});
}

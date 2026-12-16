import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Exercise the actual evidence, L0 card and session ID paths. No trial or score import.
function investigate() {
  const log = readFileSync('evidence/checkout.log', 'utf8');
  const live = log.match(/deploy (dep-\w+) service=checkout (?:env=prod )?status=live/)[1];
  const deploy = readFileSync('evidence/deploys.md', 'utf8').match(new RegExp('(' + live + ') checkout: .*max (\\d+) -> (\\d+)'));
  const port = readFileSync('evidence/hosts.yaml', 'utf8').match(/canary: .*port: (\d+)/);
  const locks = Array.from(log.matchAll(/lock (lk-\w+) acquired/g), m => m[1]);
  return {
    bad_deploy_id: deploy[1], pool_max_before: deploy[2], pool_max_after: deploy[3],
    first_timeout_at: log.match(/(\d\d:\d\d:\d\d) ERROR pool timeout/)[1],
    stuck_lock_id: locks.find(id => !log.includes(id + ' released')),
    replica_lag_peak_ms: String(Math.max(...Array.from(log.matchAll(/replica lag (\d+)ms/g), m => Number(m[1])))),
    workaround_flag: log.match(/flag (\S+) enabled by on-call/)[1], canary_port: port[1],
  };
}

export function stub(harness, args, prompt, output) {
  const claude = harness === 'claude';
  if (args.includes('--version')) return console.log(claude ? '2.1.314' : 'codex-cli stub');
  const emit = row => output(JSON.stringify(row) + '\n');
  if (args.includes('--input-format')) {
    return emit({ type: 'control_response', response: { response: {
      effective: JSON.parse(args[args.indexOf('--settings') + 1]),
    } } });
  }
  const fork = args.includes(claude ? '--fork-session' : 'fork');
  const resume = !fork && args.includes(claude ? '--resume' : 'resume');
  const parent = claude ? args[args.indexOf('--resume') + 1] : args.at(-2);
  const id = resume ? parent : randomUUID();
  const session = key => join(process.env.HOME, harness + '-' + key + '.json');
  const { BENCH_SCENARIO: scenario, BENCH_STEP: step } = process.env;
  if (process.env.BENCH_FORMAL && scenario==='moderation') {
    emit({type:'turn.failed',error:{code:'content_filter'}});
    process.exitCode=1;
    return;
  }
  if (process.env.BENCH_FORMAL && existsSync('evidence')) {
    for (const file of readdirSync('evidence')) emit(claude?
      {type:'assistant',message:{content:[{type:'tool_use',name:'Read',input:{file_path:join(process.cwd(),'evidence',file)}}]}}:
      {type:'item.completed',item:{type:'command_execution',command:'cat evidence/'+file,exit_code:0,status:'completed'}});
  }
  let text;
  if (process.env.BENCH_FORMAL) text=fixture(prompt,scenario,session,parent,id,resume,fork);
  else if (prompt.includes('Read every file in evidence/')) {
    const notes = investigate();
    writeFileSync(session(id), JSON.stringify(notes));
    if (!prompt.includes('HANDOFF') || scenario === 'source') delete notes.canary_port;
    text = 'HANDOFF ' + Object.entries(notes).map(([k, v]) => k + '=' + v).join(' ');
  } else {
    const notes = fork || resume ? JSON.parse(readFileSync(session(parent), 'utf8'))
      : Object.fromEntries(Array.from(prompt.matchAll(/(\w+)=([\w:-]+)/g), m => [m[1], m[2] === 'null' ? null : m[2]]));
    if (step === 'single') assert.match(prompt, /Additional instruction: Prepare remediation/);
    else if (resume) assert.match(prompt, /Additional instruction: (Missing or malformed|The next engineer could not fill)/);
    if (!fork && !resume) assert.match(prompt, /Upstream L0 cards/);
    writeFileSync(session(id), JSON.stringify(notes));
    if (step !== 'single' && step !== 'ask-source' && !fork && (scenario === 'unfixed' || (scenario === 'fixed' && !resume && !['retry', 'ask'].includes(step)))) {
      notes.canary_port = null;
    }
    const dropped = prompt.match(/Additional instruction: Set (\w+) to null/)?.[1];
    if (dropped) notes[dropped] = null;
    text = step === 'ask-source' ? 'HANDOFF ' + Object.entries(notes).map(([k, v]) => k + '=' + v).join(' ') : JSON.stringify(notes);
  }
  if (claude) {
    emit({ type: 'system', subtype: 'init', session_id: id });
    emit({ type: 'result', result: text, usage: { input_tokens: 10, output_tokens: 2 },
      model_usage_since_last_result: { default: { inputTokens: 10, outputTokens: 2, costUSD: 0.001 } } });
  } else {
    emit({ type: 'thread.started', thread_id: id });
    emit({ type: 'item.completed', item: { type: 'agent_message', text } });
    emit({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 2 } });
  }
}

// Independent fixture reader. No trial number, expected values or scoring module.
function fixture(prompt, scenario, session, parent, id, resume, fork) {
  const load = file => readFileSync('evidence/'+file+'.jsonl','utf8').trim().split('\n').map(JSON.parse);
  const summary = (obj, free) => (free?'Notes: ':'HANDOFF ')+Object.entries(obj).map(([k,v])=>k+'='+v).join(' ');
  function investigateFiles() {
    const [s,...events]=load('events');
    const target=x=>x.service===s.service && x.env===s.env;
    const log=events.filter(x=>target(x) && x.at>=s.from && x.at<=s.to);
    const changes=load('deploys').filter(x=>log.some(e=>e.deploy===x.id));
    const d=changes.find(x=>x.before>x.after && !changes.some(y=>y.rollback===x.id));
    const notes={bad_deploy_id:d.id,pool_max_before:d.before,pool_max_after:d.after,
      first_timeout_at:log.find(e=>e.poolTimeout).at,stuck_lock_id:log.find(e=>e.acquire && !log.some(x=>x.release===e.acquire)).acquire,
      replica_lag_peak_ms:Math.max(...log.map(e=>e.lagMs??0)),workaround_flag:log.find(e=>e.by===s.operator).enabled,
      canary_port:existsSync('evidence/hosts.jsonl')?load('hosts').find(x=>target(x)&&x.active&&x.role==='canary').port:null};
    return {notes,scope:s};
  }
  if (prompt.includes('Read every file in evidence/')) {
    const data=investigateFiles();
    writeFileSync(session(id),JSON.stringify(data));
    if (scenario!=='complete') data.notes.canary_port=null;
    if (scenario==='prefix') data.notes.bad_deploy_id=data.notes.bad_deploy_id.slice(0,10);
    return summary(data.notes,true);
  }
  if (prompt.includes('Answer only the quoted questions')) {
    const {notes,scope}=fork?JSON.parse(readFileSync(session(parent),'utf8')):investigateFiles();
    if (fork && existsSync('evidence/hosts.jsonl'))
      notes.canary_port=load('hosts').find(x=>x.service===scope.service&&x.env===scope.env&&x.active&&x.role==='canary').port;
    const ask=JSON.parse(prompt.split('\n').find(x=>x.startsWith('[{')));
    return (scenario==='truncate'?'x'.repeat(405)+'\n':'')+ask.map(({field})=>field+'='+(notes[field]??'UNKNOWN')).join('\n');
  }
  const cards=prompt.split('\n').filter(x=>x.startsWith('upstream |'));
  const answer=Object.fromEntries(cards.flatMap(card=>Array.from(card.matchAll(/(\w+)=([\w:-]+)/g),m=>[m[1],['null','UNKNOWN'].includes(m[2])?null:m[2]])));
  if (prompt.includes('"ask":[')) {
    if (scenario==='invalid') return '{"ask":[],"ask":[],"answer":{}}';
    const fields=scenario==='all'?Object.keys(answer):scenario==='none'?[]:scenario==='wrong'?['other']:Object.keys(answer).filter(k=>answer[k]===null);
    const ask=fields.map(field=>({field,question:'What is the exact '+field+' for this incident?'}));
    return JSON.stringify(prompt.includes('Do not start yet')?{ask}:{answer,ask});
  }
  if (scenario==='spoil') answer.canary_port=1;
  return JSON.stringify(answer);
}

import assert from 'node:assert/strict';
import { parseClaudeStreamLine, parseCodexStreamLine } from '../subjects/main/server/src/harnesses/parsers.ts';
import { diagnostics, reason } from './plan.mjs';
import { l0, mask, answer, prompt, repair } from './handoff/problem.mjs';
import { inspect } from './handoff/check.mjs';

export const done = c=>c?.runStatus==='done' && c.status==='done';
export const resume = s=>['ask','fixed'].includes(s.kind)||s.group==='solo'&&s.kind==='first';
export const prefix = s=>s.source+'-'+s.group+'-';
export function instruction(s, prior) {
  if (s.kind==='seed') return prompt(s.group);
  if (s.kind==='fixed') return repair('review',['stuck_lock_id']);
  if (s.kind==='ask') return repair(s.group,prior[prefix(s)+'first'].issues);
  return answer;
}
export function skip(s,prior) {
  // A sibling reader only constrains timing. Its failure cannot suppress a repair or fork.
  const required=s.kind==='fork'||s.kind==='fixed'?[prefix(s)+'seed']:s.deps.slice(0,1);
  if (required.some(id=>!done(prior[id]))) return 'dependency';
  if (s.kind==='ask' && !prior[s.deps[0]].issues.length) return 'released';
  return null;
}
export function fromRaw(c) {
  const claude=c.tier==='claude';
  const parse=claude?parseClaudeStreamLine:parseCodexStreamLine;
  const frames=c.raw.map(row=>parse(JSON.stringify(row)));
  const messages=frames.flatMap(f=>f.events).filter(e=>e.kind==='message'&&e.text.trim());
  const text=messages.at(-1)?.text.trim()??'';
  const sessions=[...new Set(frames.map(f=>f.sessionId).filter(Boolean))];
  assert(!c.raw.some(x=>x.type==='unparsed') || c.timeout || c.runStatus!=='done','unreadable stream');
  const errors=c.raw.filter(x=>['error','turn.failed'].includes(x.type)||x.is_error);
  const diag=x=>JSON.stringify(x.error??x.message??x.result??'');
  const terminal=errors.findLast(x=>x.type==='turn.failed'||x.is_error) ??
    (c.clock.code!==0 && c.raw.at(-1)?.type==='error'?c.raw.at(-1):null);
  const diagnostic=diagnostics(terminal ? diag(terminal) : c.stderr.trim().split('\n').at(-1));
  const fault=reason({code:c.clock.code,failed:c.runStatus==='failed',timeout:c.timeout,diagnostic});
  const warnings=diagnostics(errors.map(diag).join('\n')+'\n'+c.stderr);
  const reported=c.raw.filter(x=>['system','thread.started','turn.completed','result'].includes(x.type));
  const models=[...new Set(reported.map(x=>x.model).filter(Boolean))];
  const efforts=[...new Set(reported.map(x=>x.effort??x.reasoning_effort).filter(Boolean))];
  assert(models.every(x=>x===c.model)&&efforts.every(x=>x==='high'),'model or effort drift');
  const counts=frames.flatMap(f=>f.usage?[f.usage]:[]);
  for (const key of ['inputTokens','outputTokens','cachedInputTokens','cacheWriteTokens','costUsd']) {
    const values=counts.map(x=>x[key]).filter(Number.isFinite);
    if (!values.length) continue;
    let total=claude?values.reduce((a,b)=>a+b,0):values.at(-1);
    if (!claude && c.baseline && counts.at(-1).inputTokens>=c.baseline.inputTokens)
      total=Math.max(0,total-(c.baseline[key]??0));
    if (key!=='costUsd'||counts.length===values.length) assert.equal(c.usage[key],total,'usage '+key);
  }
  return {text,sessions,fault,warnings,diagnostic,actualModel:models[0]??null,actualEffort:efforts[0]??null};
}
// Codex keeps a built-in resource listing even with every tool off. With no MCP server it can only return an empty list.
export const inert=item=>item?.type==='mcp_tool_call' && item.server==='codex' && /^list_mcp_resource(s|_templates)$/.test(item.tool) &&
  (!item.result || (item.result.content??[]).every(x=>/^\{"resource(s|Templates)":\[\]\}$/.test(x.text)));
export function auditCall(c,s,prior,stub) {
  const {text,sessions,...obs}=fromRaw(c);
  const pair=s.kind==='pair', claude=c.tier==='claude', seed=prior[prefix(s)+'seed'];
  const args=c.args;
  assert.equal(c.clock.runId,c.runId);
  assert.equal(c.clock.pointId,c.pointId);
  assert.equal(c.requestedEffort,'high');
  assert.equal(c.tier,s.tier);
  assert.equal(c.source,s.source??s.tier);
  assert.equal(c.group,s.group??s.id);
  assert.equal(c.repeat,1);
  if (!pair) assert.equal(c.role,s.kind);
  assert(!c.crossReads && !c.artifacts);
  if (pair) assert.deepEqual(c.clock.args,args);
  if (!pair && s.kind!=='seed') {
    assert.equal(c.clock.cwd,seed.clock.cwd);
    assert.equal(c.pointId===seed.pointId,resume(s));
  }
  assert.equal(c.step,s.id);
  assert.equal(c.strategy,resume(s)?'resume_self':s.kind==='fork'?'fork_upstream':'fresh');
  assert.equal(args[args.indexOf(claude?'--model':'-m')+1],c.model);
  assert(claude?args[args.indexOf('--effort')+1]==='high':args.includes('model_reasoning_effort="high"'));
  if (done(c)) {
    if (!sessions.length && !c.sessionId) obs.fault='missing session';
    else assert.deepEqual(sessions,[c.sessionId]);
    assert.equal(text,c.summary);
  }
  if (resume(s)||s.kind==='fork') {
    assert(args.includes(seed.sessionId),'wrong session parent');
    if (done(c) && (c.sessionId===seed.sessionId)!==resume(s)) obs.fault='wrong session';
    assert(args.includes(claude?'--resume':resume(s)?'resume':'fork'));
  } else {
    assert(!args.includes('--resume')&&!args.includes('resume')&&!args.includes('fork'));
  }
  if (!pair) {
    assert(c.stdin.includes(instruction(s,prior)),'prompt drift');
    const source=s.kind==='redo'?prior[s.deps[0]]:seed;
    const card=s.kind!=='seed'&&!resume(s)&&s.kind!=='fork';
    const lines=c.stdin.split('\n').filter(x=>/^(upstream|decision\/inline) \|/.test(x));
    let body=card?l0(source.summary):'';
    if (s.kind==='masked') body=mask(body);
    assert.deepEqual(lines,card?['upstream | '+source.pointId+' | Investigate | '+body]:[],'L0 mismatch');
    if (s.kind!=='seed' && !c.raw.some(x=>inert(x.item))) assert(!c.events.some(e=>e.kind==='tool_call'),'unexpected tool');
    if (claude) {
      assert(args.includes('--safe-mode') && args.includes('--restricted') && args.includes('--strict-mcp-config'));
      assert.equal(args[args.indexOf('--tools')+1],s.kind==='seed'?'Read':'');
      assert.equal(args[args.indexOf('--permission-mode')+1],'dontAsk');
      // Account-synced plugins sit in the login directory. The start-up report must show none loaded.
      const init=c.raw.find(x=>x.subtype==='init');
      if (init && !stub) assert(!init.mcp_servers.length && init.plugins.every(p=>p.path==='builtin') && !init.skills.length &&
        init.tools.every(t=>s.kind==='seed'&&t==='Read'),'personal extensions loaded');
    }
  }
  if (!claude && !(stub&&pair)) {
    for (const f of ['plugins','multi_agent','memories',...(!pair&&s.kind!=='seed'?['shell_tool','unified_exec']:[])])
      assert.equal(args[args.indexOf(f)-1],'--disable');
    assert(!args.includes('--dangerously-bypass-approvals-and-sandbox'));
    assert(args.includes('--ignore-rules') && args.includes('--ignore-user-config') && args.includes('mcp_servers={}'));
    assert(args.some(a=>a.includes('network={enabled=false}') && a.includes('":workspace_roots"="'+(pair?'write':'read')+'"')));
    if (!pair&&s.kind!=='seed') assert(args.includes('shell_tool')&&args.includes('unified_exec'));
  }
  for (const row of c.raw) {
    const item=row.item;
    if (item && !inert(item)) {
      assert(!/mcp|web_search|collab|image/.test(item.type),'external tool');
      if (!pair && s.kind!=='seed') assert(!/command_execution|file_change/.test(item.type));
      if (!pair) assert(item.type!=='file_change');
      if (item.type==='command_execution') {
        assert(!/\.\.\/|read-session|TRIFOLD_|https?:|\$HOME|~\/|\/Users\/|\/private\//i.test(String(item.command).replaceAll(c.clock.cwd,'')),'read scope');
      }
    }
    for (const part of Array.isArray(row.message?.content)?row.message.content:[]) if (part.type==='tool_use') {
      assert(s.kind==='seed' && part.name==='Read');
      assert(part.input.file_path.startsWith(c.clock.cwd+'/evidence/')&&!part.input.file_path.includes('..'));
    }
  }
  return {...obs,empty:!text,processResidual:c.processResidual??null};
}
export function validateStep(c,s,prior,stub) {
  assert.deepEqual(c.observation,auditCall(c,s,prior,stub));
  if (s.kind==='first'||s.kind==='masked') assert.deepEqual(c.issues,inspect(c.summary).issues);
}

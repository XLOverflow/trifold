import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { parseClaudeStreamLine, parseCodexStreamLine } from '../subjects/main/server/src/harnesses/parsers.ts';
import { request } from './handoff/request.mjs';
import { legacyDiagnostics, diagnostics, reason } from './plan.mjs';
import { briefing, l0, mask, answer, prompt, repair } from './handoff/problem.mjs';
import { inspect } from './handoff/check.mjs';

export const done = c=>c?.runStatus==='done' && c.status==='done';
export const resume = s=>['ask','fixed'].includes(s.kind)||s.group==='solo'&&s.kind==='first';
export const prefix = s=>s.source+'-'+s.group+'-';
export const materials=s=>s.kind==='recheck'||s.kind==='seed'&&s.group!=='A'?['deploys.jsonl','events.jsonl','hosts.jsonl']:
  s.kind==='seed'?['deploys.jsonl','events.jsonl']:s.kind==='fork'&&s.group==='B'?['hosts.jsonl']:[];
export function cards(s,prior) {
  if (['seed','fork'].includes(s.kind)) return [];
  const ids=[s.seedId];
  if (s.kind==='final' && s.request && prior[s.request].message.ask.length) ids.push(s.deps[0]);
  return ids.map(id=>prior[id]);
}
export function instruction(s, prior) {
  if (s.seedId) return briefing(s,prior[s.request]?.message?.ask);
  if (s.kind==='seed') return prompt(s.group);
  if (s.kind==='fixed') return repair('review',['stuck_lock_id']);
  if (s.kind==='ask') return repair(s.group,prior[prefix(s)+'first'].issues);
  return answer;
}
// Even if Q had no follow-up, the other reader still needs the original card.
export const effective=(s,prior)=>s.id.endsWith('-cross') && s.request && prior[s.request]?.message?.ask.length===0
  ? {...s,request:undefined,deps:[s.seedId]}:s;
export function skip(s,prior) {
  if (s.seedId) {
    const usable=id=>done(prior[id]) && !prior[id].observation.fault;
    if (s.request) {
      if (!usable(s.request)) return 'dependency';
      const msg=prior[s.request].message;
      if (!msg) return 'protocol';
      if (!msg.ask.length) return s.group==='N'&&s.kind==='final'?null:'no request';
    }
    return s.deps.every(usable)?null:'dependency';
  }
  // A sibling reader only constrains timing. Its failure cannot suppress a repair or fork.
  const required=s.kind==='fork'||s.kind==='fixed'?[prefix(s)+'seed']:s.deps.slice(0,1);
  if (required.some(id=>!done(prior[id]))) return 'dependency';
  if (s.kind==='ask' && !prior[s.deps[0]].issues.length) return 'released';
  return null;
}
export function fromRaw(c,modern=true) {
  const claude=c.tier==='claude';
  const parse=claude?parseClaudeStreamLine:parseCodexStreamLine;
  const frames=c.raw.map(row=>parse(JSON.stringify(row)));
  const messages=frames.flatMap(f=>f.events).filter(e=>e.kind==='message'&&e.text.trim());
  const text=messages.at(-1)?.text.trim()??'';
  const sessions=[...new Set(frames.map(f=>f.sessionId).filter(Boolean))];
  const unreadable=c.raw.some(x=>x.type==='unparsed') && !c.timeout && c.runStatus==='done';
  assert(modern||!unreadable,'unreadable stream');
  const errors=c.raw.filter(x=>['error','turn.failed'].includes(x.type)||x.is_error);
  const diag=x=>JSON.stringify(x.error??x.message??x.result??'');
  const terminal=errors.findLast(x=>x.type==='turn.failed'||x.is_error) ??
    (c.clock.code!==0 && c.raw.at(-1)?.type==='error'?c.raw.at(-1):null);
  const classify=modern?diagnostics:legacyDiagnostics;
  const terminalText=terminal ? modern?JSON.stringify(terminal):diag(terminal) : c.stderr.trimEnd().split('\n').at(-1);
  const diagnostic=classify(terminalText);
  let fault=reason({code:c.clock.code,failed:c.runStatus==='failed',timeout:c.timeout,diagnostic});
  if (modern && c.runStatus==='done') fault=null;
  const warnings=classify(errors.map(diag).join('\n')+'\n'+c.stderr);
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
    if (key==='costUsd'&&counts.length!==values.length) continue;
    if (modern && c.usage[key]!==total) fault??='usage mismatch';
    else assert.equal(c.usage[key],total,'usage '+key);
  }
  const location=terminal?{stream:'raw',index:c.raw.indexOf(terminal)}:{stream:'stderr',index:c.stderr.trimEnd().split('\n').length-1};
  return {text,sessions,...(modern?{terminal:fault?location:null}:{}),fault:unreadable?'unreadable stream':fault,warnings,diagnostic,actualModel:models[0]??null,actualEffort:efforts[0]??null};
}
// Codex keeps a built-in resource listing even with every tool off. With no MCP server it can only return an empty list.
export const inert=item=>item?.type==='mcp_tool_call' && item.server==='codex' && /^list_mcp_resource(s|_templates)$/.test(item.tool) &&
  (!item.result || (item.result.content??[]).every(x=>/^\{"resource(s|Templates)":\[\]\}$/.test(x.text)));
// Keep card bodies verbatim, including any further " | " separators.
export function receivedCards(call) {
  return (call?.stdin??'').split('\n').filter(line=>/^(upstream|decision\/inline) \|/.test(line)).map(line=>{
    const [kind,id,title,...body]=line.split(' | ');
    assert.equal(kind,'upstream','unexpected L0 delivery');
    return {id,title,body:body.join(' | ')};
  });
}
export function auditCall(c,s,prior,stub,problemHash) {
  const modern=!!s.seedId || !!c.design, readable=materials(s).length>0;
  const {text,sessions,...obs}=fromRaw(c,modern);
  const pair=s.kind==='pair', claude=c.tier==='claude', seed=prior[s.seedId??prefix(s)+'seed'];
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
    else if (modern && (sessions.length!==1||sessions[0]!==c.sessionId)) obs.fault='wrong session';
    else assert.deepEqual(sessions,[c.sessionId]);
    if (modern && text!==c.summary) obs.fault='summary mismatch';
    else assert.equal(text,c.summary);
  }
  if (resume(s)||s.kind==='fork') {
    if (modern && !args.includes(seed.sessionId)) obs.fault='wrong session';
    else assert(args.includes(seed.sessionId),'wrong session parent');
    if (modern && claude) assert(args.includes('--fork-session'));
    if (done(c) && (c.sessionId===seed.sessionId)!==resume(s)) obs.fault='wrong session';
    assert(args.includes(claude?'--resume':resume(s)?'resume':'fork'));
  } else {
    assert(!args.includes('--resume')&&!args.includes('resume')&&!args.includes('fork'));
  }
  if (!pair) {
    let expected=instruction(s,prior);
    // The first two v2 rehearsals predate the explicit eight-field wording.
    if (problemHash==='f95386513a98ad81bfe80f81588b0296ff3f833647f14632be6771caf1ea71ce' && s.kind==='seed' && s.group==='P')
      expected=expected.replace('All eight of these must fit within those first 400 units, as exact values without units:', 'Include exact values without units for');
    assert(c.stdin.includes(expected),'prompt drift');
    const received=receivedCards(c);
    if (modern) {
      const marker='Point: '+(s.kind==='seed'?'Investigate':'Remediate')+' ('+c.pointId+', v1)\n';
      const prompt=c.stdin.split(marker)[1]?.split('\n\n')[0]?.trimEnd();
      assert.equal(prompt,expected,'wrong Point instruction');
      const sources=cards(s,prior);
      assert.deepEqual(received.map(x=>[x.id,x.title]).sort(),
        sources.map(x=>[x.pointId,x.role==='seed'?'Investigate':'Remediate']).sort(),'L0 mismatch');
      assert.deepEqual(c.parents,(s.kind==='fork'?[seed]:sources).map(x=>x.pointId));
      assert.deepEqual(Object.keys(c.materials).sort(),materials(s));
      if (['draft','query'].includes(s.kind)) assert.deepEqual(c.message,request(c.summary,s.kind==='query'));
    } else {
      // Read-only legacy batches include an intentionally masked card.
      const source=s.kind==='redo'?prior[s.deps[0]]:seed;
      const card=s.kind!=='seed'&&!resume(s)&&s.kind!=='fork';
      const text=card?l0(source.summary):'';
      assert.deepEqual(received,card?[{id:source.pointId,title:'Investigate',body:s.kind==='masked'?mask(text):text}]:[],'L0 mismatch');
    }
    if (!readable && !c.raw.some(x=>inert(x.item))) assert(!c.events.some(e=>e.kind==='tool_call'),'unexpected tool');
    if (claude) {
      assert(args.includes('--safe-mode') && args.includes('--restricted') && args.includes('--strict-mcp-config'));
      assert.equal(args[args.indexOf('--tools')+1],readable?'Read':'');
      assert.equal(args[args.indexOf('--permission-mode')+1],'dontAsk');
      // Account-synced plugins sit in the login directory. The start-up report must show none loaded.
      const init=c.raw.find(x=>x.subtype==='init');
      if (init && !stub) assert(!init.mcp_servers.length && init.plugins.every(p=>p.path==='builtin') && !init.skills.length &&
        init.tools.every(t=>readable&&t==='Read'),'personal extensions loaded');
    }
  }
  if (!claude && !(stub&&pair)) {
    for (const f of ['plugins','multi_agent','memories',...(!pair&&!readable?['shell_tool','unified_exec']:[])])
      assert.equal(args[args.indexOf(f)-1],'--disable');
    assert(!args.includes('--dangerously-bypass-approvals-and-sandbox'));
    assert(args.includes('--ignore-rules') && args.includes('--ignore-user-config') && args.includes('mcp_servers={}'));
    assert(args.some(a=>a.includes('network={enabled=false}') && a.includes('":workspace_roots"="'+(pair?'write':'read')+'"')));
    if (!pair&&!readable) assert(args.includes('shell_tool')&&args.includes('unified_exec'));
  }
  const reads=new Set();
  for (const row of c.raw) {
    const item=row.item;
    if (item && !inert(item)) {
      assert(!/mcp|web_search|collab|image/.test(item.type),'external tool');
      if (!pair && !readable) assert(!/command_execution|file_change/.test(item.type));
      if (!pair) assert(item.type!=='file_change');
      if (item.type==='command_execution') {
        if (modern && !pair) {
          const cmd=String(item.command).replaceAll(c.clock.cwd+'/','');
          for (const [,file] of cmd.matchAll(/(?:evidence\/|\b)([\w.-]+\.jsonl)\b/g)) if (!materials(s).includes(file)) obs.fault='unexpected material';
          if (item.exit_code===0) for (const file of materials(s))
            if (!/^(?:\S+\s+-lc\s+['"])?(?:ls|echo|pwd)\b[^;&|]*$/.test(cmd) && (cmd.includes(file)||/evidence\/\*/.test(cmd)||String(item.aggregated_output).includes(file))) reads.add(file);
        }
        assert(!/\.\.\/|read-session|TRIFOLD_|https?:|\$HOME|~\/|\/Users\/|\/private\//i.test(String(item.command).replaceAll(c.clock.cwd,'')),'read scope');
      }
    }
    for (const part of Array.isArray(row.message?.content)?row.message.content:[]) if (part.type==='tool_use') {
      assert(readable && part.name==='Read');
      const file=part.input.file_path.slice((c.clock.cwd+'/evidence/').length);
      if (modern) {if (materials(s).includes(file)) reads.add(file); else obs.fault='unexpected material';}
      assert(part.input.file_path.startsWith(c.clock.cwd+'/evidence/')&&!part.input.file_path.includes('..'));
    }
  }
  if (modern && !pair) {
    obs.reads=[...reads].sort();
    if (done(c) && readable && reads.size!==materials(s).length) obs.fault='missing read evidence';
    if (done(c) && claude && !stub && !c.raw.some(x=>x.subtype==='init')) obs.fault='missing startup report';
  }
  return {...obs,empty:!text,processResidual:c.processResidual??null};
}
// Claude's edit worker has different permissions from a read-only handoff.
export const editTools=['Read','Edit','Write'];
export function auditClaudeEdit(c,stub) {
  const {text,sessions,...obs}=fromRaw(c);
  assert.equal(c.clock.runId,c.runId);
  assert.equal(c.clock.pointId,c.pointId);
  assert.equal(c.strategy,'fresh');
  assert.equal(c.args[c.args.indexOf('--model')+1],c.model);
  assert.equal(c.args[c.args.indexOf('--effort')+1],'high');
  assert.equal(c.args[c.args.indexOf('--tools')+1],editTools.join(','));
  assert(!c.crossReads && !c.artifacts);
  const init=c.raw.find(row=>row.subtype==='init');
  if (!stub && init) assert(!init.mcp_servers.length && !init.skills.length &&
    init.plugins.every(p=>p.path==='builtin') && init.tools.every(t=>editTools.includes(t)));
  for (const row of c.raw) for (const part of Array.isArray(row.message?.content)?row.message.content:[]) {
    if (part.type!=='tool_use') continue;
    assert(editTools.includes(part.name) && resolve(c.clock.cwd,part.input.file_path)===join(c.clock.cwd,'pools.json'),'unexpected edit tool or path');
  }
  if (c.runStatus==='done') {
    assert(init && c.sessionId && text===c.summary);
    assert.deepEqual(sessions,[c.sessionId]);
  }
  return {...obs,empty:!text,processResidual:c.processResidual??null};
}

export function validateStep(c,s,prior,stub,reused=false,problemHash) {
  const expected=s.kind==='pair' && c.harness==='claude'?auditClaudeEdit(c,stub):auditCall(c,s.kind==='pair'?{...s,tier:c.tier}:s,prior,stub,problemHash);
  if (reused) expected.fault='wrong session';
  assert.deepEqual(c.observation,expected);
  if (s.kind==='first'||s.kind==='masked') {
    // The first rehearsal predates the single-fence fix. Replay its recorded routing.
    const original=c.summary.trim().startsWith('```') && c.issues.includes('unparsed');
    assert.deepEqual(c.issues,inspect(original?'legacy '+c.summary:c.summary).issues);
  }
}

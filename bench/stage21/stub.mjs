// Independent fixture. Only the planner invents a DAG. Readers use the actual files or
// their own packet. A downstream fake gets cards and, when requested, its native prefix.
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stub } from '../handoff/stub.mjs';

function plan(prompt) {
  const distributed=prompt.includes('two private feeds');
  const sources=distributed?['A','B']:['logs'];
  const ops=[{op:'create_task',tempId:'t',title:'Analysis'}];
  for (const key of sources) ops.push({op:'create_point',taskId:'t',tempId:key,title:'['+key+'] Read',
    prompt:distributed?'Read your private feed.':'Read every file in evidence/'});
  ops.push({op:'create_point',taskId:'t',title:'Report',prompt:'Return the final JSON.',dependsOn:sources});
  return JSON.stringify({summary:'fixture',ops});
}

export function fake({claude,flags,prompt,output,planning,investigate}) {
  const emit=row=>output(JSON.stringify(row)+'\n');
  if (flags.includes('--version')) return console.log(claude?'2.1.314':'codex-cli stub');
  if (flags.includes('--input-format')) return emit({type:'control_response',response:{response:{
    effective:JSON.parse(flags[flags.indexOf('--settings')+1])}}});
  const session=id=>join(process.env.HOME,'session-'+id);
  const inherited=claude?flags.includes('--resume'):['fork','resume'].includes(flags[1]);
  const parent=inherited && (claude?flags[flags.indexOf('--resume')+1]:flags.at(-2));
  const id=parent && !flags.includes('--fork-session') && flags[1]!=='fork'?parent:randomUUID();
  const before=parent?JSON.parse(readFileSync(session(parent),'utf8')):null;
  const context=(before?.prompt??'')+prompt;
  let text;
  if (planning) text=plan(prompt);
  else if (investigate) {
    process.env.BENCH_FORMAL='1';
    process.env.BENCH_SCENARIO='complete';
    stub('codex',[],prompt,row=>{
      const message=JSON.parse(row).item?.text;
      if (message) text=message;
    });
  } else if (prompt.includes('Private feed: ')) {
    const {side,rows}=JSON.parse(prompt.split('Private feed: ').at(-1));
    const data={};
    for (const row of rows.sort((a,b)=>a.revision-b.revision)) if (row.approved) data[side+row.slot]=row.value;
    text=JSON.stringify(data);
  } else {
    const cards=prompt.split('\n').filter(s=>s.startsWith('upstream | ')).map(s=>s.split(' | ').slice(3).join(' | '));
    if (before) cards.push(before.text);
    if (context.includes('two private feeds')) {
      const readings=Object.assign({},...cards.map(c=>JSON.parse(c)));
      const metric=[1,2,3,4].map(i=>{
        const a=readings['A'+i],b=readings['B'+i];
        return context.includes('lowest combined')?-(a+b):context.includes('two-leg')?Math.min(a,b):Math.abs(b-a);
      });
      const best=Math.max(...metric);
      text=JSON.stringify({...readings,winner:metric.indexOf(best)+1,score:Math.abs(best)});
    } else text=JSON.stringify(Object.fromEntries([...cards.join(' ').matchAll(/(\w+)=([\w:-]+)/g)].map(m=>m.slice(1))));
  }
  if (!planning) writeFileSync(session(id),JSON.stringify({prompt:context,text}));
  if (claude) {
    emit({type:'system',subtype:'init',session_id:id});
    emit({type:'result',result:text,usage:{input_tokens:6,cache_read_input_tokens:3,cache_creation_input_tokens:1,output_tokens:2}});
  } else {
    emit({type:'thread.started',thread_id:id});
    emit({type:'item.completed',item:{type:'agent_message',text}});
    emit({type:'turn.completed',usage:{input_tokens:10,cached_input_tokens:3,cache_write_input_tokens:1,output_tokens:2}});
  }
}

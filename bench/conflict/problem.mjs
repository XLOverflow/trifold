import { hash } from '../handoff/problem.mjs';

export function conflictProblem(trial, slot) {
  const n = (k,m) => parseInt(hash('design-v2/conflict/'+trial+'/'+k).slice(0,8),16)%m;
  const scene = slot%2 ? 'overwrite':'paragraphs';
  const entries = Array.from({length:5+n('count',10)},(_,i)=>['pool_'+n('name'+i,10000)+'_'+i,10+n('init'+i,80)]);
  const i=n('first',entries.length-2), j=i+2+n('gap',entries.length-i-2);
  const targets=[entries[i][0],entries[j][0]];
  if (n('swap',2)) targets.reverse();
  const text=scene==='overwrite'?JSON.stringify(Object.fromEntries(entries)):
    '{\n'+entries.map(([k,v])=>JSON.stringify(k)+':'+v).join(',\n\n')+'\n}';
  return {scene,targets,files:{'pools.json':text+'\n'}};
}

// Stub only. The two fixture edits each touch exactly one line.
export function simulate(base, a, b) {
  const left=a.split('\n'),right=b.split('\n');
  let conflicts=0;
  const merged=base.split('\n').map((line,i)=>{
    if (left[i]===line) return right[i];
    if (right[i]===line || left[i]===right[i]) return left[i];
    conflicts++;
    return ['<<<<<<< A',left[i],'=======',right[i],'>>>>>>> B'].join('\n');
  });
  return {conflicts,files:{'pools.json':merged.join('\n')}};
}

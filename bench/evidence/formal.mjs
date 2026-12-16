import assert from 'node:assert/strict';
import { join } from 'node:path';
import { analyze } from '../analyze.mjs';
import { readBatch,allCalls } from '../replay.mjs';
import { redactLocalUser,redact,scan,sha256,readBundle,format,modelNames } from './export.mjs';

const pretty=x=>JSON.stringify(x,null,2)+'\n';
const digests=files=>Object.fromEntries(Array.from(files,([k,v])=>[k,sha256(v)]));
export function prepareFormal(source,id) {
  const batch=readBatch(source);
  const report=analyze(batch);
  const models=[...new Set([...Object.values(batch.config.models),...modelNames('batch.json',JSON.stringify(batch))])].sort((a,b)=>b.length-a.length);
  const paths=new Map(),sessions=new Map();
  for (const c of allCalls(batch.attempts)) {
    delete c.clock.pid;
    const cwd=c.clock.cwd;
    paths.set(cwd,'<WORK-'+sha256(cwd).slice(0,16)+'>');
    if (c.sessionId) sessions.set(c.sessionId,'<ID-'+sha256(c.sessionId).slice(0,16)+'>');
  }
  const sessionPattern=sessions.size?new RegExp([...sessions.keys()].map(RegExp.escape).join('|'),'g'):null;
  function clean(value,key) {
    // Claude splits paths across arbitrary deltas. Audit the assembled Read tool call.
    if (key==='partial_json') return '<FRAGMENT>';
    if (sessionPattern) value=value.replace(sessionPattern,x=>sessions.get(x));
    if (value.includes('/') && !value.startsWith('Workspace cwd:')) {
      for (const [cwd,alias] of paths) if (value.includes(cwd)) value=value.replaceAll(cwd,alias);
    }
    return redactLocalUser(redact(value,models,key));
  }
  const files=new Map();
  const add=(name,obj)=>{
    const text=format(name,pretty(obj),clean);
    scan(name,text,models);
    files.set(name,text);
    return JSON.parse(text);
  };

  for (const a of batch.attempts) {
    delete a.hashes;
    for (const r of a.records) add(a.key+'/'+r.step+'.json',r);
    delete a.records;
  }
  add('index.json',batch);
  add('analysis.json',report);
  add('manifest.json',{id,files:digests(files)});
  verifyFormal(files,id);
  return files;
}
export function verifyFormal(files,id) {
  const f=new Map(files);
  function take(name) {
    assert(f.has(name),'missing '+name);
    const value=JSON.parse(f.get(name));
    f.delete(name);
    return value;
  }
  const manifest=take('manifest.json');
  assert.deepEqual(manifest,{id,files:digests(f)});
  const batch=take('index.json');
  for (const a of batch.attempts) a.records=a.steps.map(k=>take(a.key+'/'+k+'.json'));
  const expected=take('analysis.json');
  assert.equal(f.size,0);
  assert.deepEqual(analyze(batch),expected,'formal analysis mismatch');
  return expected;
}
export function verifyDirectory(root,id) {
  return verifyFormal(readBundle(join(root,id)),id);
}

// One formal question in its own process: own HOME, database, port and workspaces.
// Login directories come from the parent's environment. Nothing is copied.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { requireApproval } from './plan/check.mjs';
import { callCount } from './plan.mjs';

export async function open(subject='main') {
  assert(['main','after'].includes(subject),'invalid subject');
  assert(process.env.TRIFOLD_DATA_DIR,'isolated data directory required');
  const {startServer}=await import(`../subjects/${subject}/server/src/index.ts`);
  const app=startServer({port:0,host:'127.0.0.1',dataDir:process.env.TRIFOLD_DATA_DIR,seed:false});
  app.server.listen(0,'127.0.0.1');
  await once(app.server,'listening');
  assert.notEqual(app.server.address().port,4319);
  return app;
}
export async function close(app) {
  await app.runner.shutdown();
  await new Promise(done=>app.server.close(done));
  app.store.close();
  assert(!app.server.listening && !app.runner.getLiveRunIds().length);
}
if (import.meta.main) {
  const home=realpathSync(mkdtempSync(join(tmpdir(),'measurement-')));
  for (const key of Object.keys(process.env)) if (key.startsWith('TRIFOLD_')) delete process.env[key];
  Object.assign(process.env,{HOME:home,TRIFOLD_DATA_DIR:join(home,'data')});
  const [{q,ctx}]=await once(process,'message');
  let app,item;
  // A dead scheduler must not leave an executor behind.
  process.once('disconnect',()=>{if (!item) app?.runner.shutdown().finally(()=>process.exit(1));});
  try {
    assert.equal(process.env.BENCH_MODE,ctx.stub?'stub':'real');
    if (!ctx.stub) requireApproval(ctx.subject==='main'?'A':'D');
    const {execute}=await import('./execute.mjs');
    app=await open(ctx.subject);
    item=await execute(q,{...ctx,app,home,calls:[],previous:0,cap:callCount(q)});
  } finally {
    if (app) await close(app);
    rmSync(home,{recursive:true,force:true});
  }
  process.send(item,()=>process.disconnect());
}

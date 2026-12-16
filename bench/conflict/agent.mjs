#!/usr/bin/env node
// Capture the executor itself, before Trifold parses its output or waits for pipe closure.
import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isolatedArgs } from '../handoff/agent.mjs';

const { HOME, PATH, CODEX_HOME, BENCH_SYNC, BENCH_ORDER, BENCH_SCENE, BENCH_BIN, BENCH_DIR,
  TRIFOLD_POINT_ID, TRIFOLD_RUN_ID } = process.env;
const base = join(BENCH_DIR, TRIFOLD_POINT_ID);
const prompt = readFileSync(0);
writeFileSync(base + '.txt', prompt, { flag: 'wx' }); // one launch per Point, even on retry
const env = { HOME, PATH, CODEX_HOME };
let args = process.argv.slice(2);
if (BENCH_BIN) {
  if (args[0] !== 'exec' || !args.includes('-m')) throw Error('Explicit Codex model required');
  args = isolatedArgs('codex', args, true, dirname(dirname(BENCH_BIN)));
  const index = args.findIndex(a => a.startsWith('permissions='));
  const read = '":workspace_roots"="read"';
  if (!args[index]?.includes(read)) throw Error('Unexpected permission profile');
  args[index] = args[index].replace(read, '":workspace_roots"="write"');
} else {
  Object.assign(env, { BENCH_SYNC, BENCH_ORDER, BENCH_SCENE });
  if (process.env.BENCH_ROLES) env.BENCH_ROLE = JSON.parse(process.env.BENCH_ROLES)[TRIFOLD_POINT_ID];
  args.unshift(join(import.meta.dirname, 'stub.mjs'));
}
const info = { pid:process.pid, args, cwd: process.cwd(), pointId: TRIFOLD_POINT_ID, runId: TRIFOLD_RUN_ID, startMs: null, endMs: null };
const save = () => writeFileSync(base + '.json', JSON.stringify(info));
const now = () => Number(process.hrtime.bigint()) / 1e6;
save();
const child = spawn(BENCH_BIN || process.execPath, args, { env });
child.once('spawn', () => { info.startMs = now(); save(); });
child.once('exit', (code, signal) => {
  Object.assign(info, { endMs: now(), code, signal });
  save();
});
child.once('error', e => console.error(e.message));
child.stdin.on('error', e => { if (e.code !== 'EPIPE') throw e; });
child.stdin.end(prompt);
for (const [pipe, ext] of [['stdout', '.jsonl'], ['stderr', '.stderr']]) {
  writeFileSync(base + ext, '');
  child[pipe].on('data', bytes => {
    appendFileSync(base + ext, bytes);
    process[pipe].write(bytes);
  });
}
child.once('close', code => { process.exitCode = code ?? 1; });

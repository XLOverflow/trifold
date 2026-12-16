#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

if (process.argv.includes('--version')) {
  console.log('conflict-stub/2');
  process.exit(0);
}
if (process.argv[2] !== 'exec') process.exit(1);

const prompt = readFileSync(0, 'utf8');
const [, key, file] = /Increment (\w+) in ([AB]|pools)\.json\./.exec(prompt);
const role = process.env.BENCH_ROLE ?? key;
const target = file + '.json';

const { BENCH_SYNC: sync, BENCH_ORDER: order, BENCH_SCENE: scene } = process.env;
const deadline = Date.now() + 10000;
async function wait(marker) {
  while (!existsSync(join(sync, marker))) {
    if (Date.now() > deadline) throw new Error('Barrier timed out: ' + marker);
    await sleep(10);
  }
}
function signal(action, content) {
  appendFileSync(join(sync, 'trace.jsonl'), JSON.stringify({ key, action, target, content }) + '\n');
  writeFileSync(join(sync, role + '.' + action), '');
}

// A.read -> B.read -> first.write -> second.write. Never reread to construct the write.
if (scene !== 'serial' && role === 'B') await wait('A.read');
const before = readFileSync(target, 'utf8');
signal('read', before);
const data = JSON.parse(before);
data[key]++;
const after = prompt.includes('Preserve paragraphs.')
  ? before.replace('"' + key + '":' + (data[key]-1), '"' + key + '":' + data[key])
  : JSON.stringify(data) + '\n';
if (scene !== 'serial') await wait(role === order[0] ? 'B.read' : order[0] + '.write');
writeFileSync(target, after);
signal('write', readFileSync(target, 'utf8'));

if (process.env.BENCH_ROLE) console.log(JSON.stringify({type:'thread.started',thread_id:crypto.randomUUID()}));
const item = scene === 'shell'
  ? { type: 'command_execution', command: 'update', exit_code: 0, status: 'completed' }
  : { type: 'file_change', changes: [{ path: target, kind: 'update' }], status: 'completed' };
console.log(JSON.stringify({ type: 'item.completed', item }));
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Updated ' + target } }));
console.log(JSON.stringify({ type: 'turn.completed', ...(process.env.BENCH_ROLE ? {usage:{input_tokens:10,output_tokens:2}} : {}) }));

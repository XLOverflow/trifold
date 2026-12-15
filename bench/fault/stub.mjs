#!/usr/bin/env node
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('codex-stub 1'); process.exit(0); }
if (args[0] !== 'exec') process.exit(0);
const { TRIFOLD_POINT_ID: point, TRIFOLD_RUN_ID: run, TRIFOLD_CLI: cli } = process.env;
const { scenario, names } = JSON.parse(readFileSync('input.json'));
const name = names[point];
const prompt = readFileSync(0, 'utf8');
const resume = args[1] === 'resume';
const session = resume ? args.at(-2) : randomUUID();
const emit = message => console.log(JSON.stringify(message));
const say = text => emit({ type: 'item.completed', item: { type: 'agent_message', text } });
const end = () => emit({ type: 'turn.completed' });
const fail = message => {
  emit({ type: 'turn.failed', error: { message } });
  process.exitCode = 1;
};
async function waitFor(file) {
  const deadline = Date.now() + 30000;
  while (!existsSync(file)) {
    if (Date.now() > deadline) throw new Error('Missing signal ' + file);
    await sleep(10);
  }
}

// The previous group includes any tool still holding the worker's pipes.
const marker = name + '.pid';
const previous = existsSync(marker) ? Number(readFileSync(marker)) : null;
let overlap = false;
if (previous) {
  try { process.kill(-previous, 0); overlap = true; }
  catch (e) { if (e.code !== 'ESRCH') overlap = null; }
}
writeFileSync(marker, String(process.pid));
appendFileSync('calls.jsonl', JSON.stringify({
  name, run, pid: process.pid, previous, overlap, session, prompt,
  effort: args.join(' ').match(/model_reasoning_effort="(\w+)"/)?.[1] ?? null,
}) + '\n');
emit({ type: 'thread.started', thread_id: session });

async function execute() {
  // Force the same first wave even if one process starts much faster.
  if (name === 'X1') await waitFor('release-X1');
  if (name === 'A' && Object.values(names).includes('X1')) await waitFor('X1.pid');
  if (scenario === 'midedit' && name === 'B') await waitFor('edited');
  if (name === 'A') {
    if (scenario === 'crash') return fail('fatal worker crash');
    if (scenario === 'transient' && !previous) return fail('last status: 429 Too Many Requests');
    if (scenario === 'hang') return sleep(30000);
    if (scenario === 'empty') return end();
    if (scenario === 'gaveup') say('I could not finish this. The tests still fail.');
    else if (scenario === 'nulls') say('{"deploy":"d-1","lock":null,"port":null}');
    else if (scenario === 'daemon') {
      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: ['ignore', 'inherit', 'inherit'] });
      appendFileSync('children.log', child.pid + '\n');
      child.unref();
      say('started dev server; work complete');
    } else if (scenario === 'commitcrash') {
      execFileSync(process.execPath, [cli, 'commit', '--summary', 'committed result'], { stdio: 'ignore' });
      process.exitCode = 1;
      return;
    } else {
      if (scenario === 'killserver' && !previous) {
        await waitFor('restarted');
        appendFileSync('late.log', run + '\n');
        return;
      }
      say('ok result of A');
    }
  } else say('ok result of ' + name);
  end();
}
await execute();

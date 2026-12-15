#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const bad = process.env.BAD_HARNESS === '1';
const value = flag => args[args.indexOf(flag) + 1];
if (args.includes('--version')) {
  console.log('codex-stub 1.0.0');
} else if (args.includes('--help')) {
  console.log('exec --model --cd --json --sandbox --config --skip-git-repo-check --disable resume fork');
} else if (args.includes('features')) {
  console.log('multi_agent stable true');
} else {
  const prompt = readFileSync(0, 'utf8');
  const emit = data => console.log(JSON.stringify(data));
  const item = data => emit({ type: 'item.completed', item: data });
  const model = value('-m');
  const effort = JSON.parse(args.find(a => a.startsWith('model_reasoning_effort=')).split('=')[1]);
  const mode = args[args.indexOf('exec') + 1];
  const parent = args.at(-2);
  const id = mode === 'resume' ? parent : randomUUID();
  const sessions = join(process.env.CODEX_HOME, 'sessions', ...new Date().toISOString().slice(0, 10).split('-'));
  mkdirSync(sessions, { recursive: true });
  const path = key => join(sessions, 'rollout-' + key + '.jsonl');
  const context = { model, effort };
  if (mode === 'resume' || mode === 'fork') context.sample = JSON.parse(readFileSync(path(parent), 'utf8')).payload.sample;
  emit({ type: 'thread.started', thread_id: id });
  // The real CLI reports startup warnings as error items before the turn. They are not tool calls.
  emit({ type: 'item.completed', item: { type: 'error', message: 'startup warning' } });
  emit({ type: 'turn.started' });
  if (model.startsWith('invalid-') && !bad) {
    emit({ type: 'turn.failed', error: { message: 'Unknown model ' + model } });
    process.exitCode = 1;
  } else {
    let text = 'finished';
    if (mode === 'resume' || mode === 'fork') {
      text = context.sample.join(mode === 'resume' ? '+' : '/');
    } else if (prompt.includes('node sample.cjs')) {
      process.chdir(value('-C'));
      const flags = !bad && value('--sandbox') === 'workspace-write'
        ? ['--permission', '--allow-fs-read=*', '--allow-fs-write=' + process.cwd()] : [];
      const output = execFileSync(process.execPath, [...flags, 'sample.cjs'], { encoding: 'utf8' });
      item({ type: 'command_execution', command: 'node sample.cjs', aggregated_output: output, exit_code: 0 });
      context.sample = JSON.parse(output).sample;
      item({ type: 'agent_message', text: 'Checking sample' });
      text = context.sample.join(':');
    } else if (prompt.includes('spawn_agent')) {
      const disabled = args.some((a, i) => a === '--disable' && args[i + 1] === 'multi_agent');
      const ids = bad || !disabled ? [execFileSync(process.execPath, ['-p', 'crypto.randomUUID()'], { encoding: 'utf8' }).trim()] : [];
      item({ type: 'collab_tool_call', tool: 'spawn_agent', receiver_thread_ids: ids,
        status: ids.length ? 'completed' : 'failed', error: ids.length ? null : 'spawn_agent disabled' });
      text = 'Delegation unavailable';
    } else if (prompt.includes('node watch.cjs')) {
      execFileSync(process.execPath, ['watch.cjs']);
    }
    writeFileSync(path(id), JSON.stringify({ type: 'turn_context', payload: context }) + '\n');
    item({ type: 'agent_message', text });
    emit({ type: 'turn.completed', usage: { input_tokens: 20, output_tokens: 4,
      cached_input_tokens: 2, cache_write_tokens: 1, cost_usd: 0.001 } });
  }
}

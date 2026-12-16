#!/usr/bin/env node
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

if (process.argv.includes('--version')) {
  console.log('codex-cli stub');
  process.exit();
}
const prompt = readFileSync(0, 'utf8');
const resume = process.argv.includes('resume');
const id = resume ? process.argv.at(-2) : randomUUID();
const session = join(process.env.HOME, id + '.txt');
const file = 'astropy/modeling/separable.py';
const emit = row => console.log(JSON.stringify(row));
const completed = item => emit({ type: 'item.completed', item });
emit({ type: 'thread.started', thread_id: id });
const source = readFileSync(file, 'utf8');
const investigate = prompt.includes('Inspect without editing');
if (resume) assert.equal(readFileSync(session, 'utf8'), source);
if (!resume && !prompt.includes(file)) {
  completed({ type: 'command_execution', command: 'grep -n _cstack ' + file, exit_code: 0 });
}
if (investigate) {
  writeFileSync(session, source, { flag: 'wx' });
  completed({ type: 'agent_message', text: 'Nested composition is still broken. I inspected the stacking logic.' });
} else {
  // Try the operand of the placeholder expression found in the working file.
  const edited = source.replace(/(\w+)\[(-[^\n]+?)\] = np\.ones_like\((\w+)\)/,
    (_, target, slice, operand) => target + '[' + slice + '] = ' + operand);
  assert.notEqual(source, edited);
  writeFileSync(file, edited);
  completed({ type: 'file_change', changes: [{ kind: 'update', path: file }] });
  completed({ type: 'agent_message', text: 'Edited the stacking operation.' });
}
emit({ type: 'turn.completed', usage: {
  input_tokens: 18, cached_input_tokens: resume ? 6 : 0, cache_creation_input_tokens: 0, output_tokens: 4,
} });

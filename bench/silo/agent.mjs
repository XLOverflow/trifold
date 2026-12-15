#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { appendFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isolatedArgs } from '../handoff/agent.mjs';
import { check } from './check.mjs';

const { HOME, PATH, CODEX_HOME, SILO_DIR, SILO_INPUT, SILO_MODE, SILO_BIN } = process.env;
if (!['stub', 'real'].includes(SILO_MODE) || !SILO_DIR || readdirSync('.').length) throw Error('Unsafe launch');
const args = isolatedArgs('codex', process.argv.slice(2), false, SILO_BIN && dirname(dirname(SILO_BIN)));
if (!args.includes('-C') || !args.includes('--json') || args.includes('resume') || args.includes('fork')) throw Error('Expected fresh run');
if (SILO_MODE === 'real' && !args.includes('-m')) throw Error('Missing explicit model');
args.splice(1, 0, '--ephemeral');
let compiled = '';
for await (const chunk of process.stdin.setEncoding('utf8')) compiled += chunk;
if (!compiled.includes('Readings: @SHARD@')) throw Error('Missing input slot');
if (compiled.includes('Upstream L0 cards') && !/^upstream \| p_\w+ \| Card \| /m.test(compiled)) throw Error('Unexpected L0 format');
// Only pass the typed card channel. An invalid L0 (including prose or dumped rows) is empty.
const prompt = compiled.replace(/^upstream \| (p_\w+) \| Card \| (.*)$/gm,
  (_, id, text) => 'upstream | ' + id + ' | Card | ' + JSON.stringify(check(text, []).card))
  .replace('Readings: @SHARD@', 'Readings: ' + SILO_INPUT);
const save = (name, text) => writeFileSync(join(SILO_DIR, name), text, { flag: 'wx' });
save('prompt.txt', prompt);
save('args.json', JSON.stringify(args));
save('events.jsonl', '');
save('stderr.txt', '');
const stub = join(import.meta.dirname, 'stub.mjs');
const child = SILO_MODE === 'stub'
  ? spawn(process.execPath, ['--permission', '--allow-fs-read=' + stub, stub], { env: {} })
  : spawn(SILO_BIN, args, { env: { HOME, PATH, CODEX_HOME } });
child.stdin.on('error', error => { if (error.code !== 'EPIPE') throw error; });
child.stdin.end(prompt);
for (const stream of ['stdout', 'stderr']) {
  child[stream].on('data', chunk => {
    appendFileSync(join(SILO_DIR, stream === 'stdout' ? 'events.jsonl' : 'stderr.txt'), chunk);
    process[stream].write(chunk);
  });
}
child.on('error', error => console.error(error.message));
child.on('close', code => { process.exitCode = code ?? 1; });

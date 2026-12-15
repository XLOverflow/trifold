#!/usr/bin/env node
// Keep the CLI and its tools in Trifold's process group. Capture bytes before the product parser.
import { spawn } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const env = { ...process.env };
const { PROBE_BIN, PROBE_DIR, PROBE_FLAGS, TRIFOLD_RUN_ID } = env;
const base = join(PROBE_DIR, TRIFOLD_RUN_ID);
const args = [...JSON.parse(PROBE_FLAGS), ...process.argv.slice(2)];
for (const key of Object.keys(env)) if (/^(TRIFOLD_|PROBE_)/.test(key)) delete env[key];
// Never let a compatibility retry turn into a second billed invocation.
writeFileSync(base + '.args.json', JSON.stringify(args), { flag: 'wx' });
writeFileSync(base + '.jsonl', '');
const cli = spawn(PROBE_BIN, args, { env, stdio: ['inherit', 'pipe', 'inherit'] });
if (cli.pid) writeFileSync(base + '.pid', String(cli.pid));
cli.stdout.on('data', chunk => {
  appendFileSync(base + '.jsonl', chunk);
  process.stdout.write(chunk);
});
cli.once('error', error => console.error(error.message));
cli.once('close', code => { process.exitCode = code ?? 1; });

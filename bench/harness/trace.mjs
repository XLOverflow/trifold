#!/usr/bin/env node
// Keep probes separate from the single permitted worker launch for each Run.
import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const env = { ...process.env };
const { PROBE_BIN, PROBE_DIR, PROBE_FLAGS, PROBE_PROFILE, TRIFOLD_RUN_ID } = env;
const base = join(PROBE_DIR, TRIFOLD_RUN_ID);
const args = process.argv.slice(2);
const probe = args[0] === '--version' || args.includes('--input-format');
for (const key of Object.keys(env)) if (/^(TRIFOLD_|PROBE_|BENCH_)/.test(key)) delete env[key];
if (!probe) {
  const flags = JSON.parse(PROBE_FLAGS);
  if (args[0] === 'exec') args.unshift(...flags);
  else args.push(...flags);
  if (PROBE_PROFILE) {
    if (args[0] !== '--profile') throw Error('Missing DSH profile');
    args[1] = PROBE_PROFILE;
  }
  // A compatibility retry must never turn into a second billed invocation.
  writeFileSync(base + '.args.json', JSON.stringify(args), { flag: 'wx' });
  if (args.includes('--patch')) writeFileSync(base + '.policy.yml', readFileSync(args[args.indexOf('--patch') + 1]));
  writeFileSync(base + '.jsonl', '');
  writeFileSync(base + '.stderr', '');
}
// Outlive the CLI: if this wrapper exits first on SIGTERM, Trifold takes that for the CLI's exit and
// kills the group at once, so the CLI never gets to clean up the commands it started.
process.on('SIGTERM', () => {});
const cli = spawn(PROBE_BIN, args, { env, stdio: ['inherit', 'pipe', 'pipe'] });
if (!probe && cli.pid) writeFileSync(base + '.pid', String(cli.pid));
for (const stream of ['stdout', 'stderr']) {
  cli[stream].on('data', chunk => {
    if (!probe) appendFileSync(base + (stream === 'stdout' ? '.jsonl' : '.stderr'), chunk);
    process[stream].write(chunk);
  });
}
cli.once('error', error => console.error(error.message));
cli.once('close', code => { process.exitCode = code ?? 1; });

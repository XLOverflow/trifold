#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

// Keep the snapshot's session, model and effort flags. Its normal workspace-write
// policy permits host reads and local API calls, both of which would leak answers.
// Codex runs its own binary inside the sandbox, so that install folder must be readable.
export function isolatedArgs(harness, args, investigate, install) {
  if (args[0] === '--version') return args;
  if (harness === 'claude') {
    const flags = [...args];
    const permission = flags.indexOf('--permission-mode');
    if (permission < 0) flags.push('--permission-mode', 'dontAsk');
    else flags[permission + 1] = 'dontAsk';
    return [...flags, '--safe-mode', '--restricted', '--strict-mcp-config', '--disable-slash-commands',
      '--tools', investigate ? 'Read' : '', ...(investigate ? ['--allowedTools', 'Read(./evidence/**)'] : [])];
  }
  const flags = [];
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--sandbox' || (args[i] === '-c' && args[i + 1].startsWith('sandbox_'))) { i++; continue; }
    flags.push(args[i]);
  }
  const off = ['apps', 'plugins', 'hooks', 'memories', 'multi_agent', 'multi_agent_v2',
    'computer_use', 'image_generation', 'view_image'];
  if (!investigate) off.push('shell_tool', 'unified_exec');
  return ['exec', '--strict-config', '--ignore-user-config', '--ignore-rules',
    '--enable', 'skip_host_skill_discovery', ...off.flatMap(f => ['--disable', f]),
    '-c', 'mcp_servers={}', '-c', 'web_search="disabled"', '-c', 'default_permissions="bench"',
    '-c', `permissions={bench={filesystem={":minimal"="read",":workspace_roots"="read"${install ? `,${JSON.stringify(install)}="read"` : ''}},network={enabled=false}}}`,
    ...flags];
}

if (import.meta.main) {
  const { BENCH_HARNESS: harness, BENCH_MODE: mode, HOME, PATH, CODEX_HOME, CLAUDE_CONFIG_DIR } = process.env;
  const binary = mode === 'real' && harness === 'codex'
    ? realpathSync(execFileSync('/usr/bin/which', ['codex'], { encoding: 'utf8' }).trim()) : harness;
  const args = isolatedArgs(harness, process.argv.slice(2), existsSync('evidence'), binary === harness ? null : dirname(dirname(binary)));
  let prompt = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) prompt += chunk;
  const trace = process.env.BENCH_TRACE;
  const probe = args.includes('--version') || args.includes('--input-format');
  if (!probe) {
    // Trifold bumps the Point version after every completion. Replay the original bytes.
    if (process.env.BENCH_REPLAY) prompt = readFileSync(process.env.BENCH_REPLAY, 'utf8');
    // Refuse a second physical launch for the same Run, including CLI compatibility retries.
    writeFileSync(process.env.BENCH_PROMPT, prompt, { flag: 'wx' });
    writeFileSync(trace + '.args.json', JSON.stringify(args), { flag: 'wx' });
    writeFileSync(trace + '.jsonl', '', { flag: 'wx' });
    writeFileSync(trace + '.stderr', '', { flag: 'wx' });
  }
  const clock = {pid:process.pid,runId:process.env.TRIFOLD_RUN_ID,pointId:process.env.TRIFOLD_POINT_ID,cwd:process.cwd(),startMs:null,endMs:null};
  const stamp = (key, code) => {
    if (probe || !process.env.BENCH_FORMAL) return;
    clock[key] = Number(process.hrtime.bigint())/1e6;
    clock.code = code;
    writeFileSync(trace+'.json',JSON.stringify(clock));
  };
  function output(chunk) {
    if (!probe) appendFileSync(trace + '.jsonl', chunk);
    process.stdout.write(chunk);
  }
  if (mode === 'stub') {
    const { stub } = await import('./stub.mjs');
    stamp('startMs');
    await stub(harness, args, prompt, output);
    stamp('endMs',process.exitCode??0);
  } else if (mode === 'real') {
    const env = { HOME, PATH, ...(harness === 'codex' ? { CODEX_HOME } : { CLAUDE_CONFIG_DIR }) };
    const child = spawn(binary, args, { env });
    child.once('spawn',()=>stamp('startMs'));
    child.once('exit',code=>stamp('endMs',code));
    child.stdout.on('data', output);
    child.stderr.on('data', chunk => {
      if (!probe) appendFileSync(trace + '.stderr', chunk);
      process.stderr.write(chunk);
    });
    child.stdin.on('error', error => { if (error.code !== 'EPIPE') throw error; });
    child.stdin.end(prompt);
    child.on('close', code => { process.exitCode = code ?? 1; });
  } else throw new Error('Explicit benchmark mode required');
}

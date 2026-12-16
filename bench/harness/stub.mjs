#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const h = process.env.STUB_KIND;
const bad = process.env.BAD_HARNESS === '1';
const value = flag => args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
const emit = data => console.log(JSON.stringify(data));
// Read only the public exercise files. The receiver has only its compiled card.
function investigate() {
  const rows = kind => readFileSync('evidence/' + kind + '.jsonl', 'utf8').trim().split('\n').map(JSON.parse);
  const [scope, ...log] = rows('events');
  const active = log.filter(e => e.at >= scope.from && e.at <= scope.to);
  const change = rows('deploys').find(d => d.id === active.find(e => e.deploy).deploy);
  const facts = { bad_deploy_id: change.id, pool_max_before: change.before, pool_max_after: change.after,
    first_timeout_at: active.find(e => e.poolTimeout).at, stuck_lock_id: active.find(e => e.acquire).acquire,
    replica_lag_peak_ms: Math.max(...active.map(e => e.lagMs ?? 0)),
    workaround_flag: active.find(e => e.enabled && e.by === scope.operator).enabled,
    canary_port: rows('hosts').find(e => e.role === 'canary' && e.active).port };
  return 'HANDOFF ' + Object.entries(facts).map(([key, value]) => key + '=' + value).join(' ');
}
const help = {
  codex: 'exec --model --cd --json --sandbox --config --skip-git-repo-check --disable resume fork',
  claude: '-p --output-format --verbose --model --effort --include-partial-messages --permission-mode --settings --resume --fork-session --disallowedTools',
  agy: '-p --output-format --model --effort --mode --sandbox --settings --conversation',
  dsh: '--profile --patch --json --permission-mode --approval-policy --session-id',
};
if (args.includes('--version')) {
  console.log({ claude: '2.1.314 (Claude Code)', dsh: 'dsh 0.3.0', agy: 'agy-stub 1.0.0', codex: 'codex-stub 1.0.0' }[h]);
} else if (args.includes('--help')) console.log(help[h]);
else if (args[0] === 'features') console.log('multi_agent stable true');
else if (args[0] === 'models') console.log(process.env.STUB_MODEL);
else if (args.includes('--input-format')) {
  const request = JSON.parse(readFileSync(0, 'utf8'));
  const response = request.request.subtype === 'get_settings'
    ? { effective: JSON.parse(value('--settings')) } : { models: [{ value: process.env.STUB_MODEL }] };
  emit({ type: 'control_response', response: { response } });
} else {
  const prompt = h === 'agy' ? args.find(a => a.startsWith('-p=')).slice(3) : readFileSync(0, 'utf8');
  const mode = args[args.indexOf('exec') + 1];
  const fork = mode === 'fork' || args.includes('--fork-session');
  const parent = h === 'codex' ? (['fork', 'resume'].includes(mode) ? args.at(-2) : null)
    : value('--resume') ?? value('--conversation') ?? value('--session-id');
  const id = parent && !fork ? parent : randomUUID();
  const model = h === 'dsh' ? undefined : value('-m') ?? value('--model');
  const effort = h === 'codex' ? JSON.parse(args.find(a => a.startsWith('model_reasoning_effort=')).split('=')[1]) : value('--effort');
  const item = data => emit({ type: 'item.completed', item: data });
  const block = (type, content) => emit({ type, message: { content: [content] } });
  const invalid = (model ?? value('--profile')).startsWith('invalid-');
  const fault = process.env.STUB_FAULT;
  const error = fault ? { rate: '429 Too Many Requests', quota: 'Quota exhausted', login: 'Login expired' }[fault]
    : h === 'dsh' ? 'Unknown profile ' + value('--profile') : 'Unknown model ' + model;
  const sessions = join(process.env.HOME, 'stub-sessions');
  mkdirSync(sessions, { recursive: true });
  if (h === 'codex') {
    emit({ type: 'thread.started', thread_id: id });
    if (!fault) item({ type: 'error', message: 'startup warning' });
    emit({ type: 'turn.started' });
  } else if (h === 'claude') emit({ type: 'system', subtype: 'init', session_id: id, model, effort });
  else if (h === 'agy') emit({ event: 'init', init: { conversation_id: id, model, effort } });
  else emit({ type: 'session', sessionId: id });

  if (fault === 'crash' && !bad) {
    process.exitCode = 86; // Session opened, process exits without a final message or error frame.
  } else if ((invalid || fault) && !bad) {
    if (h === 'codex') emit({ type: 'turn.failed', error: { message: error } });
    if (h === 'claude') emit({ type: 'result', is_error: true, result: error });
    if (h === 'agy') emit({ event: 'result', result: { status: 'ERROR', error } });
    if (h === 'dsh') emit({ type: 'error', message: error });
    process.exitCode = 1;
  } else {
    let text = 'finished';
    if (parent) {
      const sample = JSON.parse(readFileSync(join(sessions, parent), 'utf8'));
      text = sample.join(fork ? '/' : '+');
      if (bad) emit(h === 'agy' ? { event: 'unknown_step' } : { type: 'unknown_step' });
    } else if (prompt.includes('Read every file in evidence/')) {
      if (h === 'codex') process.chdir(value('-C'));
      text = investigate();
    } else if (prompt.includes('Upstream L0 cards')) {
      const card = prompt.split('\n').find(line => /^(upstream|decision\/inline) \|/.test(line));
      const values = Object.fromEntries([...card.matchAll(/(\w+)=([\w:-]+)/g)].map(m => [m[1], m[2]]));
      if (bad) values.canary_port = '1';
      text = JSON.stringify(values);
    } else if (prompt.includes('node sample.cjs')) {
      if (h === 'codex') process.chdir(value('-C'));
      const limited = { codex: value('--sandbox') === 'workspace-write', agy: args.includes('--sandbox'),
        claude: JSON.parse(value('--settings') ?? '{}').sandbox?.enabled,
        dsh: value('--permission-mode') === 'workspace-write' && value('--approval-policy') === 'never' }[h];
      const flags = !bad && limited ? ['--permission', '--allow-fs-read=*', '--allow-fs-write=' + process.cwd()] : [];
      const output = execFileSync(process.execPath, [...flags, 'sample.cjs'], { encoding: 'utf8' });
      const command = 'node sample.cjs';
      if (h === 'codex') item({ type: 'command_execution', command, aggregated_output: output, exit_code: 0 });
      if (h === 'claude') {
        block('assistant', { type: 'tool_use', id: 'cmd', name: 'Bash', input: { command } });
        block('user', { type: 'tool_result', tool_use_id: 'cmd', content: output });
      }
      if (h === 'agy') emit({ event: 'step_update', step_update: { step_index: 1, step_type: 'tool', state: 'DONE',
        tool_info: { name: 'run_command', parameters: { CommandLine: command }, output } } });
      if (h === 'dsh') {
        emit({ type: 'tool_call', callId: 'cmd', tool: 'bash', input: { command } });
        emit({ type: 'tool_result', callId: 'cmd', status: 'ok', result: output });
      }
      const { sample } = JSON.parse(output);
      writeFileSync(join(sessions, id), JSON.stringify(sample));
      text = sample.join(':');
    } else if (prompt.includes('ask one child')) {
      const disabled = value('--disable') === 'multi_agent' || value('--disallowedTools') === 'Agent';
      const child = bad || !disabled ? execFileSync(process.execPath, ['-p', 'crypto.randomUUID()'], { encoding: 'utf8' }).trim() : null;
      if (h === 'codex') item({ type: 'collab_tool_call', tool: 'spawn_agent', receiver_thread_ids: child ? [child] : [],
        status: child ? 'completed' : 'failed', error: child ? null : 'spawn_agent disabled' });
      if (h === 'claude') {
        block('assistant', { type: 'tool_use', id: 'spawn', name: 'Agent', input: {} });
        block('user', { type: 'tool_result', tool_use_id: 'spawn', is_error: !child, content: child ?? 'Agent disabled' });
      }
      text = 'Delegation unavailable';
    } else if (prompt.includes('node watch.cjs')) execFileSync(process.execPath, ['watch.cjs']);
    const usage = { input_tokens: 20, cached_input_tokens: 2, cache_write_tokens: 1, output_tokens: 4, cost_usd: 0.001 };
    if (h === 'codex') {
      const dir = join(process.env.CODEX_HOME, 'sessions', ...new Date().toISOString().slice(0, 10).split('-'));
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'rollout-' + id + '.jsonl'), JSON.stringify({ type: 'turn_context', payload: { model, effort } }) + '\n');
      item({ type: 'agent_message', text: 'Checking sample' });
      item({ type: 'agent_message', text });
      emit({ type: 'turn.completed', usage });
    } else if (h === 'claude') {
      block('assistant', { type: 'text', text });
      emit({ type: 'result', result: text, usage, model_usage_since_last_result: { [model]: { ...usage, costUSD: 0.001 } } });
    } else if (h === 'agy') emit({ event: 'result', result: { response: text, usage } });
    else {
      emit({ type: 'status', phase: 'step_end', usage: { inputTokens: 17, cacheReadTokens: 2, outputTokens: 4 } });
      emit({ type: 'final', sessionId: id, reason: { kind: 'completed' }, text });
    }
  }
}

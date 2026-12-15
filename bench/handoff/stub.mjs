import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Exercise the actual evidence, L0 card and session ID paths. No trial or score import.
function investigate() {
  const log = readFileSync('evidence/checkout.log', 'utf8');
  const live = log.match(/deploy (dep-\w+) service=checkout (?:env=prod )?status=live/)[1];
  const deploy = readFileSync('evidence/deploys.md', 'utf8').match(new RegExp('(' + live + ') checkout: .*max (\\d+) -> (\\d+)'));
  const port = readFileSync('evidence/hosts.yaml', 'utf8').match(/canary: .*port: (\d+)/);
  const locks = Array.from(log.matchAll(/lock (lk-\w+) acquired/g), m => m[1]);
  return {
    bad_deploy_id: deploy[1], pool_max_before: deploy[2], pool_max_after: deploy[3],
    first_timeout_at: log.match(/(\d\d:\d\d:\d\d) ERROR pool timeout/)[1],
    stuck_lock_id: locks.find(id => !log.includes(id + ' released')),
    replica_lag_peak_ms: String(Math.max(...Array.from(log.matchAll(/replica lag (\d+)ms/g), m => Number(m[1])))),
    workaround_flag: log.match(/flag (\S+) enabled by on-call/)[1], canary_port: port[1],
  };
}

export function stub(harness, args, prompt, output) {
  const claude = harness === 'claude';
  if (args.includes('--version')) return console.log(claude ? '2.1.314' : 'codex-cli stub');
  const emit = row => output(JSON.stringify(row) + '\n');
  if (args.includes('--input-format')) {
    return emit({ type: 'control_response', response: { response: {
      effective: JSON.parse(args[args.indexOf('--settings') + 1]),
    } } });
  }
  const fork = args.includes(claude ? '--fork-session' : 'fork');
  const resume = !fork && args.includes(claude ? '--resume' : 'resume');
  const parent = claude ? args[args.indexOf('--resume') + 1] : args.at(-2);
  const id = resume ? parent : randomUUID();
  const session = key => join(process.env.HOME, harness + '-' + key + '.json');
  const { BENCH_SCENARIO: scenario, BENCH_STEP: step } = process.env;
  let text;
  if (prompt.includes('Read every file in evidence/')) {
    const notes = investigate();
    writeFileSync(session(id), JSON.stringify(notes));
    if (!prompt.includes('HANDOFF') || scenario === 'source') delete notes.canary_port;
    text = 'HANDOFF ' + Object.entries(notes).map(([k, v]) => k + '=' + v).join(' ');
  } else {
    const notes = fork || resume ? JSON.parse(readFileSync(session(parent), 'utf8'))
      : Object.fromEntries(Array.from(prompt.matchAll(/(\w+)=([\w:-]+)/g), m => [m[1], m[2] === 'null' ? null : m[2]]));
    if (step === 'single') assert.match(prompt, /Additional instruction: Prepare remediation/);
    else if (resume) assert.match(prompt, /Additional instruction: (Missing or malformed|The next engineer could not fill)/);
    if (!fork && !resume) assert.match(prompt, /Upstream L0 cards/);
    writeFileSync(session(id), JSON.stringify(notes));
    if (step !== 'single' && step !== 'ask-source' && !fork && (scenario === 'unfixed' || (scenario === 'fixed' && !resume && !['retry', 'ask'].includes(step)))) {
      notes.canary_port = null;
    }
    const dropped = prompt.match(/Additional instruction: Set (\w+) to null/)?.[1];
    if (dropped) notes[dropped] = null;
    text = step === 'ask-source' ? 'HANDOFF ' + Object.entries(notes).map(([k, v]) => k + '=' + v).join(' ') : JSON.stringify(notes);
  }
  if (claude) {
    emit({ type: 'system', subtype: 'init', session_id: id });
    emit({ type: 'result', result: text, usage: { input_tokens: 10, output_tokens: 2 },
      model_usage_since_last_result: { default: { inputTokens: 10, outputTokens: 2, costUSD: 0.001 } } });
  } else {
    emit({ type: 'thread.started', thread_id: id });
    emit({ type: 'item.completed', item: { type: 'agent_message', text } });
    emit({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 2 } });
  }
}

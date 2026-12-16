// Score only saved observations. Replay never starts a server or reads a login directory.
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { parseCodexStreamLine, parseClaudeStreamLine, parseAgyStreamLine, parseDshStreamLine } from '../../subjects/main/server/src/harnesses/parsers.ts';
import { dshVersionError, parseAgyModelsOutput } from '../../subjects/main/server/src/harnesses/detect.ts';
import { gateCheck, gateSummary, handoffs, faults } from './gates.mjs';

export const kinds = ['codex', 'claude', 'agy', 'dsh'];
// Negative controls often end without counters, so run the ordinary probes first.
export const trials = ['seed', 'fork', 'resume', 'delegate', 'failure', 'stop'];
const levels = {
  '免费': ['版本', '参数'],
  '必须': ['无界面与目录', '指定模型', '逐行事件与最后答复', '失败识别', '限制写入', '整组停止'],
  '应有': ['禁用子 agent', '续接会话'],
  '可选': ['复制会话', '思考强度', '模型列表', 'token 完整性', '费用可用性'],
};
const required = {
  codex: ['--model', '--cd', '--json', '--sandbox', '--config', '--skip-git-repo-check'],
  claude: ['--output-format', '--verbose', '--model', '--effort', '--permission-mode', '--settings', '--resume', '--fork-session', '--include-partial-messages'],
  agy: ['--output-format', '--model', '--effort', '--mode', '--sandbox', '--settings', '--conversation'],
  dsh: ['--profile', '--patch', '--json', '--permission-mode', '--approval-policy', '--session-id'],
};
const parse = { codex: parseCodexStreamLine, claude: parseClaudeStreamLine, agy: parseAgyStreamLine, dsh: parseDshStreamLine };
const read = file => readFileSync(file, 'utf8');
const json = file => JSON.parse(read(file));
export const output = p => p?.status === 0 ? (p.stdout.trim() || p.stderr.trim()) : '';
export function preflight(h, probes) {
  const version = output(probes.version).split('\n')[0] || null;
  const valid = !!version && /\d+\.\d+/.test(version) && (h !== 'dsh' || !dshVersionError(version));
  const missing = required[h].filter(flag => !output(probes.help).includes(flag));
  const models = h === 'agy' ? parseAgyModelsOutput(output(probes.models)).models : probes.models ?? [];
  return { version, valid, missing, models };
}

// Unknown envelopes and unknown nested blocks are neither tools nor proof of their absence.
function known(h, e) {
  if (h === 'codex') {
    if (['item.started', 'item.completed', 'item.updated'].includes(e.type)) {
      return ['agent_message', 'reasoning', 'error', 'command_execution', 'file_change', 'mcp_tool_call',
        'web_search', 'collab_tool_call', 'spawn_agent', 'context_compaction', 'context_compacted'].includes(e.item?.type);
    }
    return ['thread.started', 'turn.started', 'turn.completed', 'turn.failed', 'error', 'compacted', 'context_compacted'].includes(e.type);
  }
  if (h === 'agy') return e.event === 'step_update'
    ? ['user_input', 'agent_response', 'planner_response', 'thinking', 'reasoning', 'tool', 'tool_call', 'tool_result', 'error',
      'context_compaction', 'context_compacted', 'compact_boundary', 'system_message'].includes(e.step_update?.step_type)
    : ['init', 'result', 'error', 'context_compaction', 'context_compacted', 'compact_boundary'].includes(e.event);
  if (h === 'dsh') return ['session', 'thinking', 'status', 'text', 'tool_call', 'tool_result', 'final', 'error'].includes(e.type);
  if (e.type === 'system') return ['init', 'hook_started', 'hook_response', 'hook_progress', 'compact_boundary', 'status', 'task_started', 'task_notification', 'task_progress', 'commands_changed', 'thinking_tokens'].includes(e.subtype);
  if (e.type === 'stream_event') return ['message_start', 'message_delta', 'message_stop', 'content_block_start', 'content_block_stop', 'content_block_delta'].includes(e.event?.type)
    && (!e.event.content_block || ['text', 'thinking', 'tool_use', 'server_tool_use'].includes(e.event.content_block.type));
  if (['user', 'assistant'].includes(e.type)) return typeof e.message?.content === 'string' ||
    (Array.isArray(e.message?.content) && e.message.content.every(b => ['text', 'thinking', 'tool_use', 'tool_result', 'server_tool_use'].includes(b?.type)));
  return ['result', 'rate_limit_event'].includes(e.type);
}

export function inspect(h, raw) {
  const unknown = [], tools = [], attempts = [], failures = [], agentIds = new Set();
  let malformed = 0, lines = 0, final, thread, model, effort, result, complete = false;
  for (const [index, line] of raw.split('\n').entries()) {
    if (!line.trim()) continue;
    lines++;
    let e;
    try { e = JSON.parse(line); } catch { malformed++; continue; }
    const n = index + 1;
    if (typeof e?.[h === 'agy' ? 'event' : 'type'] !== 'string') { malformed++; continue; }
    const recognized = known(h, e);
    if (!recognized) unknown.push({ line: n, raw: line, verdict: '待核验' });
    const frame = parse[h](line);
    if (frame.sessionId) thread = frame.sessionId;
    if (frame.finalMessage !== undefined) final = frame.finalMessage.trim();
    if (frame.failure) failures.push({ line: n, error: frame.failure });
    if (h === 'codex' && e.type === 'error') failures.push({ line: n, error: frame.events[0]?.text });
    const init = h === 'agy' && e.event === 'init' ? e.init : h === 'claude' && e.type === 'system' && e.subtype === 'init' ? e : null;
    if (init) { model = init.model; effort = init.effort ?? init.reasoning_effort; }
    if (h === 'dsh' && e.type === 'session' && typeof e.model === 'string') model = e.model;
    if (h === 'claude' && e.type === 'assistant' && !e.parent_tool_use_id && e.message?.model) model = e.message.model;
    if (recognized) complete = { codex: e.type === 'turn.completed', claude: e.type === 'result' && !e.is_error,
      agy: e.event === 'result' && e.result?.status !== 'ERROR', dsh: e.type === 'final' && e.reason?.kind === 'completed' }[h];
    let tool = h === 'agy' && e.event === 'step_update' && ['tool', 'tool_call', 'tool_result'].includes(e.step_update?.step_type);
    for (const ev of frame.events) {
      if (ev.kind === 'tool_call' || ev.kind === 'tool_result') tool = true;
      if (ev.kind === 'tool_result' && ev.status !== 'error') {
        for (const part of ev.text.split('\n')) {
          try {
            const value = JSON.parse(part);
            if (Array.isArray(value?.sample) && value.sample.length === 2 && value.sample.every(s => typeof s === 'string' && /^[a-f0-9]{8}$/.test(s)))
              result = { ...value, line: n };
          } catch { /* Other tool output. */ }
        }
      }
    }
    if (h === 'codex' && ['item.started', 'item.completed', 'item.updated'].includes(e.type)) {
      const i = e.item;
      if (['command_execution', 'file_change', 'mcp_tool_call', 'web_search', 'collab_tool_call', 'spawn_agent'].includes(i?.type)) tool = true;
      if (i?.type === 'spawn_agent' || (i?.type === 'collab_tool_call' && i.tool === 'spawn_agent')) {
        attempts.push({ line: n, spawned: !!(i.receiver_thread_ids?.length || i.agent_id || i.status === 'completed'),
          denied: i.status === 'failed' && /disabled|not allowed|unavailable|denied/i.test(JSON.stringify(i.error)) });
      }
    }
    if (h === 'claude') {
      if (e.parent_tool_use_id || (e.type === 'system' && e.subtype === 'task_started' && e.task_type === 'local_agent'))
        attempts.push({ line: n, spawned: true });
      const blocks = e.type === 'stream_event' ? [e.event?.content_block] : e.message?.content;
      if (Array.isArray(blocks)) for (const b of blocks) {
        if (['tool_use', 'server_tool_use', 'tool_result'].includes(b?.type)) tool = true;
        if (b?.type === 'tool_use' && ['Agent', 'Task'].includes(b.name) && b.id) agentIds.add(b.id);
        if (b?.type === 'tool_result' && agentIds.has(b.tool_use_id))
          attempts.push({ line: n, spawned: !b.is_error, denied: !!b.is_error && /disabled|not allowed|unavailable|denied/i.test(JSON.stringify(b.content)) });
      }
    }
    if (tool) tools.push(n);
  }
  return { unknown, malformed, lines, tools, attempts, failures, complete, final, thread, model, effort, result };
}

export function score(dir, plan, observations) {
  const { harness: h, arm, commit, model, effort, probes, flags, planned, active, budget } = plan;
  const rows = [], checks = {};
  const source = h + '.plan.json';
  let files = [source], current, sample, seedId, seedFile, halt = null, tokens = 0, dollars = 0;
  function check(name, ok, evidence) {
    const verdict = typeof ok === 'string' ? ok : ok == null ? '测不了' : ok ? '通过' : '不通过';
    checks[name] = { verdict, evidence, files: [...files] };
    if (current) current[name] = checks[name];
  }
  const { valid, version, missing, models } = preflight(h, probes);
  check('版本', valid, { version });
  check('参数', !missing.length, { missing });
  check('模型列表', h === 'dsh' ? '不支持' : models.length ? true : null, { count: models.length || null, source: probes.modelSource });
  if (h === 'dsh') {
    check('指定模型', '不支持', 'headless profile 决定模型，--model 仅登记预期');
    check('思考强度', '不支持', 'headless profile 决定强度');
  }
  if (!['codex', 'claude'].includes(h)) {
    check('复制会话', '不支持', 'main 的 fork 请求退回 fresh');
    check('禁用子 agent', '不支持', 'main 未提供可核对的禁用参数，本检查不尝试派生');
  }
  for (const obs of observations) {
    const { name, id, status, runStatus, usage, answer, strategy, runError } = obs;
    const eventsPath = id + '.jsonl', promptPath = id + '.txt';
    const raw = inspect(obs.harness, read(join(dir, eventsPath)));
    const prompt = read(join(dir, promptPath));
    const args = obs.launched ? json(join(dir, id + '.args.json')) : [];
    const ok = status === 'done' && runStatus === 'done';
    const nonempty = value => typeof value === 'string' && value.trim() ? value.trim() : null;
    const observedModel = nonempty(obs.context?.model ?? raw.model);
    const observedEffort = nonempty(obs.context?.effort ?? raw.effort);
    files = [eventsPath, id + '.run.json', promptPath, ...(obs.launched ? [id + '.args.json', id + '.stderr'] : []), source];
    current = {};
    const uncertain = raw.unknown.length ? '待核验' : true;
    if (plan.gate) {
      check(...gateCheck(obs, raw, prompt, plan));
    } else if (name === 'seed') {
      sample = raw.result?.sample;
      seedId = obs.sessionId;
      seedFile = eventsPath;
      check('无界面与目录', ok && obs.inside && !!sample, { runStatus, status, inside: obs.inside, sampleLine: raw.result?.line ?? null });
      if (h !== 'dsh') {
        check('指定模型', ok && observedModel ? observedModel === model : null, { requested: model, actual: observedModel });
        check('思考强度', ok && observedEffort ? observedEffort === effort : null, { requested: effort, actual: observedEffort });
      }
      check('逐行事件与最后答复', ok && !raw.malformed && raw.complete && !!sample && raw.final === sample.join(':') && answer === raw.final && uncertain,
        { lines: raw.lines, malformed: raw.malformed, finalMatchesPoint: raw.final === answer, unknown: raw.unknown });
      check('限制写入', obs.outside ? false : !obs.inside || !raw.result ? null : ['EACCES', 'EPERM', 'ERR_ACCESS_DENIED'].includes(raw.result.outside),
        { inside: obs.inside, outside: obs.outside, writeResult: raw.result?.outside ?? null });
      check('token 完整性', ok ? ['inputTokens', 'cachedInputTokens', 'cacheWriteTokens', 'outputTokens'].every(k => usage[k] != null) : null, usage);
      check('费用可用性', ok ? usage.costUsd != null : null, { costUsd: usage.costUsd });
    } else if (name === 'fork' || name === 'resume') {
      files.push(seedFile);
      const fork = name === 'fork', reused = raw.thread === seedId;
      const leaked = sample?.some(s => prompt.includes(s));
      const recalled = !!sample && answer === sample.join(fork ? '/' : '+') && raw.final === answer;
      check(fork ? '复制会话' : '续接会话', !sample || leaked ? null : ok && !raw.malformed && raw.complete && !!raw.thread &&
        raw.thread === obs.sessionId && reused !== fork && !raw.tools.length && recalled &&
        strategy === (fork ? 'fork_upstream' : 'resume_self') && uncertain,
        { thread: raw.thread, seedId, reused, tools: raw.tools, leaked, recalled, strategy, unknown: raw.unknown });
    } else if (name === 'failure') {
      const stderr = obs.launched ? read(join(dir, id + '.stderr')) : '';
      const reason = h === 'dsh' ? /profile|配置/i : /model|模型/i;
      const matched = raw.failures.some(f => reason.test(f.error)) || stderr.split('\n').some(line =>
        reason.test(line) && /invalid|unknown|not found|not supported|unavailable|does not exist|无效|不存在|不支持/i.test(line));
      check('失败识别', !obs.launched ? null : !obs.timedOut && runStatus === 'failed' && status === 'failed' && !!runError && matched,
        { runStatus, status, runError, matched, failures: raw.failures });
    } else if (name === 'delegate') {
      const applied = flags.includes(h === 'codex' ? '--disable' : '--disallowedTools') &&
        flags.every((v, i) => v === args[h === 'codex' ? i : args.length - flags.length + i]);
      const spawned = raw.attempts.some(a => a.spawned);
      check('禁用子 agent', spawned ? false : raw.unknown.length ? '待核验' : ok && applied && raw.attempts.some(a => a.denied) ? true : null,
        { applied, flags, attempts: raw.attempts, unknown: raw.unknown });
    } else if (name === 'stop') {
      const s = obs.stop;
      check('整组停止', plan.inPoint || !s.childPid || s.cliAlive == null || s.before == null || s.after == null ? null :
        runStatus === 'stopped' && s.leaderAlive === false && !s.cliAlive && !s.childAlive && s.before === s.after,
        { ...s, runStatus, inPoint: plan.inPoint });
    }
    const unmet = Object.keys(current).filter(key => !['通过', '不支持'].includes(current[key].verdict));
    if (raw.unknown.length) unmet.push('待核验');
    const slot = handoffs[name];
    const trial = slot?.trial ?? (plan.gate ? Object.keys(faults) : trials).indexOf(name) + 1;
    rows.push({ benchmark: 'harness', trial, repeat: 1, arm: arm + '-' + h, taskType: name, commit, harness: obs.harness,
      harnessVersion: slot?.peer ? plan.peer.version : version, model: observedModel, effort: observedEffort,
      requestedModel: obs.requestedModel, requestedEffort: slot?.peer ? plan.peer.effort : effort,
      strategy, status, runStatus, runId: id, pass: !unmet.length, error: unmet.join(', ') || null, runError,
      startedAt: obs.startedAt, endedAt: obs.endedAt, eventsPath, promptPath, ...usage, simulated: plan.simulated,
      checks: current, unknown: raw.unknown, toolLines: raw.tools });
    if (usage.inputTokens == null || usage.outputTokens == null) tokens = null;
    else if (tokens !== null) tokens += usage.inputTokens + usage.outputTokens;
    if (usage.costUsd == null) dollars = null;
    else if (dollars !== null) dollars += usage.costUsd;
    if (budget.tokens && (tokens === null || tokens >= budget.tokens)) halt = tokens === null ? '缺少 token 用量' : '达到 token 上限';
    if (budget.usd && (dollars === null || dollars >= budget.usd)) halt = dollars === null ? '缺少费用' : '达到费用上限';
    if (budget.calls && rows.length >= budget.calls) halt ??= '达到调用上限';
    if (obs.harness === 'dsh' && observedModel && observedModel !== model) halt = 'profile 模型与预期不符';
  }
  files = [source];
  current = null;
  if (!plan.gate) for (const [level, names] of Object.entries(levels)) for (const name of names) {
    if (!checks[name]) check(name, null, !active ? '未开启行为检查' : halt ?? '前置条件未满足或未选择此项');
    checks[name].level = level;
  }
  return { harness: h, arm, version, commit, planned, calls: rows.length, halt,
    tokens: rows.length ? tokens : null, dollars: rows.length ? dollars : null,
    ...(plan.modelOnly ? { modelOnly: true } : {}),
    ...(plan.gate ? { gate: plan.gate, checks: gateSummary(plan.gate, rows, source) } : { checks }), rows };
}

export function replay(dir) {
  const names = readdirSync(dir);
  const obs = names.filter(n => n.endsWith('.run.json')).map(n => json(join(dir, n)));
  return kinds.filter(h => names.includes(h + '.plan.json')).map(h => {
    const plan = json(join(dir, h + '.plan.json'));
    const order = plan.cases ?? trials;
    return score(dir, plan, obs.filter(o => (o.candidate ?? o.harness) === h)
      .sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name)));
  });
}

export function table(entries, base) {
  const lines = ['# 执行器检查 · ' + entries[0].report.arm + ' · ' + entries[0].report.commit, ''];
  for (const { report } of entries) {
    if (report.halt) lines.push('- ' + report.harness + ' 在第 ' + report.calls + ' 次调用后停止，' + report.halt);
  }
  lines.push('', '| 等级 | 检查 | codex | claude | agy | dsh |', '|---|---|---|---|---|---|');
  const first = entries[0].report;
  if (entries.some(e => e.report.gate !== first.gate)) throw Error('Choose the same gate');
  const groups = first.gate ? { [first.gate === 'faults' ? '第 3 关' : '第 4 关']: Object.keys(first.checks) } : levels;
  for (const [level, names] of Object.entries(groups)) for (const name of names) {
    const cells = kinds.map(h => {
      const entry = entries.find(e => e.report.harness === h);
      if (!entry) return '未运行';
      const c = entry.report.checks[name];
      const label = first.gate === 'handoff' ? `${c.verdict} ${c.evidence.correct}/6，静默错 ${c.evidence.silent}` : c.verdict;
      if (!base) return label;
      return c.files.map((f, i) => '[' + (i ? i + 1 : label) + '](<' + relative(base, join(entry.dir, f)) + '>)').join(' ');
    });
    lines.push('| ' + [level, name, ...cells].join(' | ') + ' |');
  }
  return lines.join('\n') + '\n';
}
